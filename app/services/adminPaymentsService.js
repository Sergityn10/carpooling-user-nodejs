import Stripe from "stripe";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import AppError from "../utils/appError.js";
import { methods as cryptoUtils } from "../utils/crypto.js";
import {
  ACTIVE_INCIDENT_STATUSES,
  INCIDENT_STATUS,
  INCIDENT_TYPES,
  NO_CAPTURE_INCIDENT_TYPES,
  PAYMENT_STATE_GROUPS,
} from "../constants/payments.js";
import { notificationsService } from "./notificationsService.js";
import {
  applyStripeState,
  localStateFromStripe,
  retrieveForSync,
} from "./paymentReconciliationService.js";
import {
  isEscrowPaymentIntent,
  refundReservaPayment,
  releaseEscrowOrReport,
} from "./reservaPaymentService.js";
import { trayectosService } from "./trayectosService.js";

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const DAY_MS = 24 * 60 * 60 * 1000;
// Las retenciones caducan a los 7 días: se avisa cuando faltan unos 2.
const EXPIRING_HOLD_AGE_DAYS = 5;

const isActive = (incident) => ACTIVE_INCIDENT_STATUSES.includes(incident.status);

/**
 * Acciones que un admin puede hacer sobre un pago según su estado REAL en
 * Stripe. El panel solo muestra lo que devuelve esta función, y performAction
 * la vuelve a comprobar antes de mover dinero.
 *
 * @param {object} paymentIntent con latest_charge expandido.
 * @param {{ incidents?: object[], tripStatus?: string|null }} context
 */
export function getAllowedActions(paymentIntent, { incidents = [], tripStatus = null } = {}) {
  const actions = ["sync"];
  const active = incidents.filter(isActive);
  const has = (...types) => active.some((i) => types.includes(i.type));

  switch (localStateFromStripe(paymentIntent)) {
    case "requires_capture":
      if (!has(...NO_CAPTURE_INCIDENT_TYPES)) actions.push("capture");
      actions.push("release");
      break;
    case "succeeded":
      actions.push("refund");
      if (
        isEscrowPaymentIntent(paymentIntent) &&
        !paymentIntent.metadata?.escrow_transfer_id &&
        !paymentIntent.latest_charge?.amount_refunded &&
        !has(...NO_CAPTURE_INCIDENT_TYPES) &&
        String(tripStatus ?? "").toLowerCase() === "finalizado"
      ) {
        actions.push("transfer");
      }
      break;
    case "canceled":
      // Solo hay deuda si trayectos confirmó que el viaje se hizo.
      if (has(INCIDENT_TYPES.AUTHORIZATION_EXPIRED)) actions.push("recovery-link");
      break;
    default:
  }
  return actions;
}

// ─── Consultas ───

async function loadUsers(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, name: true, surname: true, email: true },
  });
  return new Map(
    users.map((user) => {
      const { id, name, surname, email } = cryptoUtils.decryptFields(user, ["name", "surname"]);
      return [id, { id, name: [name, surname].filter(Boolean).join(" ") || null, email }];
    }),
  );
}

const toIncidentDto = (i) => ({
  id: i.id,
  payment_intent_id: i.payment_intent_id,
  type: i.type,
  status: i.status,
  last_error: i.last_error,
  recovery_payment_intent_id: i.recovery_payment_intent_id,
  resolution_note: i.resolution_note,
  resolved_at: i.resolved_at,
  created_at: i.created_at,
});

const person = (users, id) => (id ? (users.get(id) ?? { id, name: null, email: null }) : null);

function toPaymentDto({ id, payment, incidents, users }) {
  // La incidencia puede existir antes que la fila del pago.
  const source = payment ?? incidents[0] ?? {};
  return {
    id,
    amount_cents: source.amount ?? 0,
    currency: source.currency ?? "eur",
    state: payment?.state ?? null,
    failure_reason: payment?.failure_reason ?? null,
    id_reserva: source.id_reserva ?? null,
    id_trayecto: source.id_trayecto ?? null,
    payer: person(users, source.payer_user_id),
    recipient: person(users, source.recipient_user_id),
    created_at: source.created_at ?? null,
    incidents: incidents.map(toIncidentDto),
  };
}

/** Condiciones comunes a payment_intents y payment_incidents. */
function commonWhere({ user_id, trip_id, reservation_ids, from, to }) {
  const where = {};
  if (user_id) where.OR = [{ payer_user_id: user_id }, { recipient_user_id: user_id }];
  if (trip_id) where.id_trayecto = trip_id;
  if (reservation_ids) where.id_reserva = { in: reservation_ids };
  if (from || to) where.created_at = { ...(from && { gte: from }), ...(to && { lte: to }) };
  return where;
}

export async function listPayments(filters) {
  const { scope, state, incident_type, page = 1, limit = 20 } = filters;
  const paging = { skip: (page - 1) * limit, take: limit, orderBy: { created_at: "desc" } };
  const common = commonWhere(filters);
  let ids;
  let total;

  if (scope === "attention") {
    const where = {
      ...common,
      status: { in: ACTIVE_INCIDENT_STATUSES },
      ...(incident_type ? { type: incident_type } : {}),
    };
    // Una fila por pago aunque tenga varias incidencias.
    const groups = await prisma.paymentIncident.groupBy({
      by: ["payment_intent_id"],
      where,
      _min: { created_at: true },
      orderBy: { _min: { created_at: "asc" } },
      skip: paging.skip,
      take: paging.take,
    });
    ids = groups.map((g) => g.payment_intent_id);
    total = (
      await prisma.paymentIncident.findMany({
        where,
        distinct: ["payment_intent_id"],
        select: { payment_intent_id: true },
      })
    ).length;
  } else {
    const where = {
      id_reserva: { not: null },
      ...common,
      ...(state ? { state: { in: PAYMENT_STATE_GROUPS[state] } } : {}),
    };
    if (incident_type) {
      const matching = await prisma.paymentIncident.findMany({
        where: { type: incident_type },
        select: { payment_intent_id: true },
      });
      where.stripe_payment_id = { in: matching.map((m) => m.payment_intent_id) };
    }
    const [rows, count] = await Promise.all([
      prisma.paymentIntent.findMany({ where, ...paging, select: { stripe_payment_id: true } }),
      prisma.paymentIntent.count({ where }),
    ]);
    ids = rows.map((r) => r.stripe_payment_id);
    total = count;
  }

  const [payments, incidents] = await Promise.all([
    prisma.paymentIntent.findMany({ where: { stripe_payment_id: { in: ids } } }),
    prisma.paymentIncident.findMany({
      where: { payment_intent_id: { in: ids } },
      orderBy: { created_at: "desc" },
    }),
  ]);
  const users = await loadUsers(
    [...payments, ...incidents].flatMap((r) => [r.payer_user_id, r.recipient_user_id]),
  );
  const byId = new Map(payments.map((p) => [p.stripe_payment_id, p]));

  return {
    data: ids.map((id) =>
      toPaymentDto({
        id,
        payment: byId.get(id),
        incidents: incidents.filter((i) => i.payment_intent_id === id),
        users,
      }),
    ),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

export async function getSummary({ user_id } = {}, now = Date.now()) {
  const debtWhere = {
    type: INCIDENT_TYPES.AUTHORIZATION_EXPIRED,
    status: { in: ACTIVE_INCIDENT_STATUSES },
    // La deuda es del pasajero, no del conductor.
    ...(user_id ? { payer_user_id: user_id } : {}),
  };
  const mine = commonWhere({ user_id });

  const [byType, debt, expiringHolds, config] = await Promise.all([
    prisma.paymentIncident.groupBy({
      by: ["type"],
      where: { ...mine, status: { in: ACTIVE_INCIDENT_STATUSES } },
      _count: { _all: true },
    }),
    prisma.paymentIncident.aggregate({ where: debtWhere, _sum: { amount: true }, _count: { _all: true } }),
    prisma.paymentIntent.count({
      where: {
        ...mine,
        id_reserva: { not: null },
        state: { in: PAYMENT_STATE_GROUPS.held },
        created_at: { lte: new Date(now - EXPIRING_HOLD_AGE_DAYS * DAY_MS) },
      },
    }),
    user_id
      ? prisma.walletConfig.findUnique({
          where: { user_id },
          select: { payments_enabled: true, payments_block_reason: true },
        })
      : null,
  ]);

  const blocked = config?.payments_enabled === false;
  return {
    open_incidents: byType.reduce((sum, t) => sum + t._count._all, 0),
    by_type: Object.fromEntries(byType.map((t) => [t.type, t._count._all])),
    debt_cents: debt._sum.amount ?? 0,
    debt_count: debt._count._all,
    expiring_holds: expiringHolds,
    ...(user_id
      ? { block: { blocked, reason: blocked ? config.payments_block_reason : null } }
      : {}),
  };
}

function toStripeDto(paymentIntent) {
  const charge = paymentIntent.latest_charge ?? null;
  return {
    status: localStateFromStripe(paymentIntent),
    amount_received_cents: paymentIntent.amount_received ?? 0,
    amount_refunded_cents:
      paymentIntent.status === "succeeded" ? (charge?.amount_refunded ?? 0) : 0,
    cancellation_reason: paymentIntent.cancellation_reason ?? null,
    last_error: paymentIntent.last_payment_error?.message ?? null,
    capture_before: charge?.payment_method_details?.card?.capture_before
      ? new Date(charge.payment_method_details.card.capture_before * 1000).toISOString()
      : null,
    escrow: isEscrowPaymentIntent(paymentIntent),
    transferred: Boolean(
      paymentIntent.metadata?.escrow_transfer_id ||
        (paymentIntent.status === "succeeded" && paymentIntent.transfer_data?.destination),
    ),
    driver_amount_cents: driverAmount(paymentIntent),
  };
}

function driverAmount(paymentIntent) {
  const fromMetadata = parseInt(paymentIntent.metadata?.driver_price_cents ?? "", 10);
  if (Number.isFinite(fromMetadata)) return fromMetadata;
  return Number.isFinite(paymentIntent.application_fee_amount)
    ? paymentIntent.amount - paymentIntent.application_fee_amount
    : null;
}

async function loadContext(id, adminToken) {
  const [payment, incidents] = await Promise.all([
    prisma.paymentIntent.findUnique({ where: { stripe_payment_id: id } }),
    prisma.paymentIncident.findMany({
      where: { payment_intent_id: id },
      orderBy: { created_at: "desc" },
    }),
  ]);
  if (!payment && incidents.length === 0) {
    throw new AppError("Pago no encontrado", 404, "PAYMENT_NOT_FOUND");
  }
  const idReserva = payment?.id_reserva ?? incidents[0]?.id_reserva ?? null;
  const reserva = await trayectosService.getReservaAsAdmin(idReserva, adminToken);
  return { payment, incidents, idReserva, reserva };
}

export async function getPaymentDetail(id, { adminToken } = {}) {
  const { payment, incidents, reserva } = await loadContext(id, adminToken);
  const incidentIds = incidents.map((i) => i.id);

  // Un cs_ es un checkout sin pagar: todavía no hay pago en Stripe.
  let paymentIntent = null;
  let stripeError = null;
  if (id.startsWith("pi_")) {
    try {
      paymentIntent = await retrieveForSync(id);
    } catch (error) {
      stripeError = error?.message ?? "No se pudo consultar Stripe";
    }
  }

  const history = await prisma.paymentAdminAction.findMany({
    where: { OR: [{ payment_intent_id: id }, { incident_id: { in: incidentIds } }] },
    orderBy: { created_at: "desc" },
    take: 50,
  });
  const source = payment ?? incidents[0];
  const users = await loadUsers([
    source.payer_user_id,
    source.recipient_user_id,
    ...history.map((h) => h.admin_id),
  ]);
  const trip = reserva?.Trayecto ?? null;

  return {
    ...toPaymentDto({ id, payment, incidents, users }),
    stripe: paymentIntent ? toStripeDto(paymentIntent) : null,
    stripe_error: stripeError,
    reservation: reserva
      ? {
          id: reserva.id_reserva,
          status: reserva.status,
          payment_status: reserva.stripe_payment_intent_status ?? null,
        }
      : null,
    trip: trip
      ? { id: trip.id, origen: trip.origen, destino: trip.destino, hora: trip.hora, status: trip.status }
      : null,
    allowed_actions: paymentIntent
      ? getAllowedActions(paymentIntent, { incidents, tripStatus: trip?.status })
      : [],
    history: history.map((h) => ({
      id: h.id,
      action: h.action,
      reason: h.reason,
      result: h.result,
      detail: h.detail,
      admin: person(users, h.admin_id),
      created_at: h.created_at,
    })),
  };
}

// ─── Acciones ───

const escapeHtml = (text) =>
  String(text ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

/** Ejecuta una acción dejando constancia, salga bien o mal. */
async function audited(entry, run) {
  const row = await prisma.paymentAdminAction.create({ data: entry });
  const finish = (result, detail) =>
    prisma.paymentAdminAction
      .update({
        where: { id: row.id },
        data: { result, detail: detail ? String(detail).slice(0, 500) : null },
      })
      .catch((err) =>
        console.error("[adminPayments] Error cerrando la auditoría:", err?.message ?? err),
      );
  try {
    const outcome = await run();
    await finish("succeeded", outcome?.detail);
    return outcome;
  } catch (error) {
    await finish("failed", error?.message ?? error);
    if (error?.type?.startsWith?.("Stripe")) {
      throw new AppError(`Stripe rechazó la operación: ${error.message}`, 502, "STRIPE_ERROR");
    }
    throw error;
  }
}

async function assertReservationNotPaid(idReserva, exceptPaymentId) {
  const other = await prisma.paymentIntent.findFirst({
    where: {
      id_reserva: idReserva,
      stripe_payment_id: { not: exceptPaymentId },
      state: { in: [...PAYMENT_STATE_GROUPS.held, ...PAYMENT_STATE_GROUPS.charged] },
    },
    select: { stripe_payment_id: true },
  });
  if (other) {
    throw new AppError(
      `La reserva ya tiene otro pago activo (${other.stripe_payment_id})`,
      409,
      "ALREADY_PAID",
    );
  }
}

/**
 * Invalida el enlace anterior. Lanza si ya se pagó: crear otro cobraría dos veces.
 */
async function closePreviousRecovery(incident) {
  const sessionId = incident.recovery_checkout_session_id;
  if (!sessionId) return;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.status === "complete") {
    const paidId = session.payment_intent?.id ?? session.payment_intent;
    if (paidId) await applyStripeState(await retrieveForSync(paidId), { force: true });
    throw new AppError("El enlace anterior ya se ha pagado", 409, "ALREADY_PAID");
  }
  if (session.status === "open") await stripe.checkout.sessions.expire(sessionId);
}

async function createRecoverySession(paymentIntent, incident) {
  const metadata = paymentIntent.metadata ?? {};
  const destination =
    metadata.destination_account ||
    paymentIntent.transfer_data?.destination?.id ||
    paymentIntent.transfer_data?.destination;
  const driverCents = driverAmount(paymentIntent);
  if (!destination || !driverCents || driverCents <= 0) {
    throw new AppError(
      "El pago original no indica a qué conductor hay que pagar",
      409,
      "MISSING_TRANSFER_DATA",
    );
  }

  const origin = (process.env.MY_ORIGIN || "http://localhost:4000").replace(/\/$/, "");
  const returnUrl = `${origin}/api/payment/stripe-redirect?target=${encodeURIComponent("youconnext://perfil")}`;
  const { escrow_transfer_id: _t, escrow_released_at: _r, ...original } = metadata;

  return stripe.checkout.sessions.create(
    {
      mode: "payment",
      submit_type: "pay",
      ...(paymentIntent.customer
        ? { customer: paymentIntent.customer?.id ?? paymentIntent.customer }
        : {}),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: paymentIntent.currency,
            unit_amount: paymentIntent.amount,
            product_data: {
              name: "Pago pendiente de tu viaje",
              description: "El cobro original no se pudo completar",
            },
          },
        },
      ],
      payment_intent_data: {
        // El viaje ya se hizo: se cobra y se paga al conductor en el momento.
        capture_method: "automatic",
        application_fee_amount: paymentIntent.amount - driverCents,
        transfer_data: { destination },
        metadata: {
          ...original,
          type: "reserva",
          escrow: "false",
          recovery_incident_id: incident.id,
          recovery_of: paymentIntent.id,
        },
      },
      metadata: {
        type: "reserva_recovery",
        id_reserva: incident.id_reserva ?? "",
        recovery_incident_id: incident.id,
      },
      success_url: returnUrl,
      cancel_url: returnUrl,
    },
    {
      // Dos admins a la vez obtienen el mismo enlace, no dos.
      idempotencyKey: `recovery-${incident.id}-${incident.recovery_checkout_session_id ?? "first"}`,
    },
  );
}

async function notifyRecovery({ payerUserId, amountCents, url }) {
  const user = payerUserId
    ? await prisma.user.findUnique({
        where: { id: payerUserId },
        select: { id: true, email: true, name: true },
      })
    : null;
  if (!user) return { email: false, push: false };

  const { name } = cryptoUtils.decryptFields(user, ["name"]);
  const amount = `${(amountCents / 100).toFixed(2).replace(".", ",")} €`;
  const greeting = name ? `Hola, ${name}:` : "Hola:";
  const text = `No pudimos completar el cobro de tu último viaje (${amount}). Puedes pagarlo en las próximas 24 horas con este enlace:`;

  const [email, push] = await Promise.all([
    notificationsService.sendEmail({
      to: user.email,
      subject: "Tienes un pago pendiente de tu viaje",
      text: `${greeting}\n\n${text}\n${url}\n\nEl equipo de YouConnext`,
      html: `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(text)}</p><p><a href="${escapeHtml(url)}">Pagar ${escapeHtml(amount)}</a></p><p>El equipo de YouConnext</p>`,
    }),
    notificationsService.sendPushToUser({
      userId: user.id,
      title: "Tienes un pago pendiente",
      body: `Completa el pago de ${amount} de tu último viaje.`,
      data: { type: "payment_recovery", url },
    }),
  ]);
  return { email: Boolean(email), push: Boolean(push) };
}

async function sendRecoveryLink(paymentIntent, incidents) {
  const incident = incidents.find(
    (i) => isActive(i) && i.type === INCIDENT_TYPES.AUTHORIZATION_EXPIRED,
  );
  if (incident.id_reserva) await assertReservationNotPaid(incident.id_reserva, paymentIntent.id);
  await closePreviousRecovery(incident);
  // Trayectos solo acepta el pago nuevo si sabe que el original se canceló.
  await applyStripeState(paymentIntent, { force: true });

  const session = await createRecoverySession(paymentIntent, incident);
  const { count } = await prisma.paymentIncident.updateMany({
    where: { id: incident.id, status: { in: ACTIVE_INCIDENT_STATUSES } },
    data: {
      status: INCIDENT_STATUS.AWAITING_PAYMENT,
      recovery_checkout_session_id: session.id,
      last_error: null,
    },
  });
  if (count === 0) {
    await stripe.checkout.sessions.expire(session.id).catch(() => {});
    throw new AppError("La incidencia se cerró mientras tanto", 409, "INCIDENT_CLOSED");
  }

  const notified = await notifyRecovery({
    payerUserId: incident.payer_user_id ?? paymentIntent.metadata?.id_user,
    amountCents: paymentIntent.amount,
    url: session.url,
  });
  return {
    detail: `Enlace ${session.id}. Email: ${notified.email ? "sí" : "no"}, push: ${notified.push ? "sí" : "no"}`,
    recovery: { url: session.url, notified },
  };
}

const ACTION_HANDLERS = {
  sync: async () => ({}),
  capture: async (pi) => {
    await stripe.paymentIntents.capture(pi.id);
    return {};
  },
  release: async (pi) => {
    await stripe.paymentIntents.cancel(pi.id, { cancellation_reason: "requested_by_customer" });
    return {};
  },
  refund: async (pi) => {
    const refund = await refundReservaPayment(pi, { reason: "requested_by_customer" });
    return { detail: refund.id };
  },
  transfer: async (pi) => {
    const release = await releaseEscrowOrReport(pi.id);
    if (!release.released) {
      throw new AppError(`No se pudo transferir: ${release.reason}`, 409, "TRANSFER_FAILED");
    }
    return { detail: release.transfer_id };
  },
  "recovery-link": sendRecoveryLink,
};

/**
 * Ejecuta una acción de admin: relee el pago en Stripe, comprueba que se puede,
 * actúa allí y refleja el resultado en la BD.
 */
export async function performAction({ id, action, reason, adminId, adminToken }) {
  const { incidents, idReserva, reserva } = await loadContext(id, adminToken);
  if (!idReserva) {
    throw new AppError("Este pago no es de una reserva", 409, "NOT_A_RESERVATION_PAYMENT");
  }

  return audited(
    { admin_id: adminId, action, payment_intent_id: id, reason },
    async () => {
      const paymentIntent = await retrieveForSync(id);
      const allowed = getAllowedActions(paymentIntent, {
        incidents,
        tripStatus: reserva?.Trayecto?.status,
      });
      if (!allowed.includes(action)) {
        throw new AppError(
          "Esta acción no es posible con el estado actual del pago en Stripe. Sincroniza y vuelve a intentarlo.",
          409,
          "ACTION_NOT_ALLOWED",
        );
      }

      const outcome = await ACTION_HANDLERS[action](paymentIntent, incidents);
      if (action === "recovery-link") return outcome;

      try {
        await applyStripeState(await retrieveForSync(id), { force: true });
      } catch (error) {
        if (action === "sync") throw error;
        // El dinero ya se ha movido: no es un fallo de la acción.
        console.error("[adminPayments] Error guardando el resultado:", error?.message ?? error);
        return {
          ...outcome,
          detail: `${outcome.detail ?? ""} Hecho en Stripe; la conciliación actualizará la BD.`.trim(),
          pending_sync: true,
        };
      }
      return outcome;
    },
  );
}

/** Cierra una incidencia sin mover dinero (p. ej. deuda perdonada). */
export async function dismissIncident({ id, reason, adminId }) {
  const incident = await prisma.paymentIncident.findUnique({ where: { id } });
  if (!incident) throw new AppError("Incidencia no encontrada", 404, "INCIDENT_NOT_FOUND");
  if (!isActive(incident)) {
    throw new AppError("La incidencia ya está cerrada", 409, "INCIDENT_CLOSED");
  }

  return audited(
    {
      admin_id: adminId,
      action: "dismiss",
      payment_intent_id: incident.payment_intent_id,
      incident_id: id,
      target_user_id: incident.payer_user_id,
      reason,
    },
    async () => {
      // Que no se pueda pagar una deuda ya cerrada.
      await closePreviousRecovery(incident);
      const { count } = await prisma.paymentIncident.updateMany({
        where: { id, status: { in: ACTIVE_INCIDENT_STATUSES } },
        data: {
          status: INCIDENT_STATUS.DISMISSED,
          resolution_note: reason,
          resolved_at: new Date(),
        },
      });
      if (count === 0) {
        throw new AppError("La incidencia ya está cerrada", 409, "INCIDENT_CLOSED");
      }
      return {};
    },
  );
}

/** Impide (o vuelve a permitir) que un usuario haga reservas de pago. */
export async function setPaymentBlock({ userId, blocked, reason, adminId }) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw new AppError("Usuario no encontrado", 404, "USER_NOT_FOUND");

  await audited(
    { admin_id: adminId, action: blocked ? "block" : "unblock", target_user_id: userId, reason },
    async () => {
      const data = {
        payments_enabled: !blocked,
        payments_block_reason: blocked ? reason : null,
        updated_by: adminId,
      };
      await prisma.walletConfig.upsert({
        where: { user_id: userId },
        create: { user_id: userId, ...data },
        update: data,
      });
      return {};
    },
  );
  return { blocked, reason: blocked ? reason : null };
}
