import Stripe from "stripe";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import { trayectosService } from "./trayectosService.js";
import { sseManager } from "./sseManager.js";
import { notificationsService } from "./notificationsService.js";
import { cacheService } from "./cacheService.js";
import {
  shouldUseEscrow,
  isEscrowDueForRelease,
} from "../utils/stripeAuthWindow.js";
import { INCIDENT_TYPES } from "../constants/payments.js";
import {
  openIncidentSafely,
  resolveIncidents,
} from "./paymentIncidentsService.js";
import { lockPaymentIntent } from "./paymentLedgerService.js";

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

/**
 * Pagos de reservas. Dos modos:
 *
 * - Preautorización (viaje en los próximos días): destination charge con
 *   capture_method "manual". Se retiene la tarjeta y se cobra al acabar el
 *   viaje; al capturar, Stripe envía la parte del conductor a su cuenta.
 *
 * - Custodia (viaje lejano): la retención de tarjeta caduca a los 7 días, así
 *   que se cobra al reservar y el dinero se queda en la cuenta de la
 *   plataforma ("separate charges and transfers"). Al acabar el viaje se
 *   transfiere la parte del conductor (releaseEscrowPayment). Si se cancela
 *   antes, basta con reembolsar.
 */

export function isEscrowPaymentIntent(paymentIntent) {
  return paymentIntent?.metadata?.escrow === "true";
}

/**
 * Decide el modo de cobro de una reserva según la fecha del trayecto.
 */
export async function getReservaPaymentMode({ tripId, tripDate } = {}) {
  // La fecha del servicio de trayectos manda: la del cliente solo es respaldo
  // (decide cuándo se libera el dinero, no debe poder manipularse).
  let date = tripId ? await trayectosService.getTripDate(tripId) : null;
  if (!date && tripDate) {
    const fallback = new Date(tripDate);
    date = Number.isFinite(fallback.getTime()) ? fallback : null;
  }
  const escrow = shouldUseEscrow(date);
  return { escrow, tripDate: date ? date.toISOString() : null };
}

/**
 * Parámetros de payment_intent_data (sin metadata) para el Checkout.
 */
export function reservaPaymentIntentOptions({
  pricing,
  destinationAccount,
  escrow,
  idReserva,
}) {
  if (escrow) {
    return {
      capture_method: "automatic",
      transfer_group: `reserva_${idReserva ?? "sin_id"}`,
    };
  }
  return {
    application_fee_amount: pricing.application_fee_cents,
    capture_method: "manual",
    transfer_data: { destination: destinationAccount },
  };
}

/**
 * Parámetros de la sesión de Checkout según el modo. Van en la raíz de la
 * sesión: Stripe rechaza payment_method_options dentro de payment_intent_data.
 *
 * Las autorizaciones extendidas son opcionales: si Stripe no las ha habilitado
 * en la cuenta, pedirlas hace fallar el checkout ("not eligible for the
 * requested card features"), incluso con "if_available".
 */
export function reservaCheckoutSessionOptions({ escrow }) {
  if (escrow || process.env.STRIPE_EXTENDED_AUTHORIZATION !== "true") return {};
  return {
    payment_method_options: {
      card: { request_extended_authorization: "if_available" },
    },
  };
}

/**
 * Metadatos comunes que identifican el modo de cobro.
 */
export function reservaPaymentModeMetadata(mode) {
  return {
    escrow: String(Boolean(mode?.escrow)),
    trip_date: mode?.tripDate ?? "",
  };
}

async function resolvePlatformUserId() {
  const fromEnv =
    process.env.PLATFORM_USER_ID ?? process.env.COMMISSION_USER_ID ?? null;
  if (fromEnv) return fromEnv;
  const admin = await prisma.user.findFirst({
    where: { role_id: 2 },
    select: { id: true },
  });
  return admin?.id ?? null;
}

/**
 * Apunta en el monedero interno el ingreso del conductor y la comisión de la
 * plataforma (en custodia no se apuntan al cobrar, sino al liberar). Es
 * idempotente por (payment_intent, reserva, tipo), igual que el webhook.
 */
async function recordReleaseInWallet({
  paymentIntentId,
  idReserva,
  currency,
  receiverUserId,
  driverAmountCents,
  commissionCents,
}) {
  const platformUserId = await resolvePlatformUserId();
  const entries = [
    {
      userId: receiverUserId,
      type: "reservation_revenue",
      amount: driverAmountCents,
      description: "Reserva (ingreso)",
    },
  ];
  if (platformUserId && Number.isFinite(commissionCents)) {
    entries.push({
      userId: platformUserId,
      type: "commision",
      amount: commissionCents,
      description: "Reserva (comisión)",
    });
  }

  await prisma.$transaction(async (tx) => {
    await lockPaymentIntent(tx, paymentIntentId);
    for (const entry of entries) {
      if (!entry.userId) continue;
      const already = await tx.walletTransaction.findFirst({
        where: {
          stripe_payment_intent_id: paymentIntentId,
          id_reserva: idReserva,
          type: entry.type,
        },
        select: { id: true },
      });
      if (already) continue;

      await tx.walletAccount.upsert({
        where: { user_id_currency: { user_id: entry.userId, currency } },
        create: { user_id: entry.userId, currency, balance: 0 },
        update: {},
      });
      const acc = await tx.walletAccount.findUnique({
        where: { user_id_currency: { user_id: entry.userId, currency } },
        select: { id: true, balance: true },
      });
      const balanceBefore = Number(acc.balance ?? 0);
      const updated = await tx.walletAccount.update({
        where: { id: acc.id },
        data: { balance: { increment: entry.amount } },
        select: { balance: true },
      });
      await tx.walletTransaction.create({
        data: {
          wallet_account_id: acc.id,
          user_id: entry.userId,
          currency,
          id_reserva: idReserva,
          type: entry.type,
          amount: entry.amount,
          balance_before: balanceBefore,
          balance_after: Number(updated.balance ?? balanceBefore + entry.amount),
          description: entry.description,
          stripe_payment_intent_id: paymentIntentId,
        },
      });
    }
  });
}

/**
 * Libera al conductor el dinero de una reserva cobrada en custodia.
 * Idempotente: si ya se transfirió, devuelve la transferencia existente.
 *
 * @returns {{ released: boolean, reason?: string, transfer_id?: string, amount?: number }}
 */
export async function releaseEscrowPayment(paymentIntentOrId) {
  const paymentIntent =
    typeof paymentIntentOrId === "string"
      ? await stripe.paymentIntents.retrieve(paymentIntentOrId, {
          expand: ["latest_charge"],
        })
      : paymentIntentOrId;

  if (!isEscrowPaymentIntent(paymentIntent)) {
    return { released: false, reason: "not_escrow" };
  }
  if (paymentIntent.status !== "succeeded") {
    return { released: false, reason: `status_${paymentIntent.status}` };
  }
  const metadata = paymentIntent.metadata ?? {};
  if (metadata.escrow_transfer_id) {
    return {
      released: false,
      reason: "already_released",
      transfer_id: metadata.escrow_transfer_id,
    };
  }

  let charge = paymentIntent.latest_charge;
  if (typeof charge === "string") {
    charge = await stripe.charges.retrieve(charge);
  }
  if (!charge?.id) {
    return { released: false, reason: "charge_not_found" };
  }
  if (charge.refunded || Number(charge.amount_refunded ?? 0) > 0) {
    return { released: false, reason: "refunded" };
  }

  const destination = metadata.destination_account;
  const driverAmountCents = parseInt(metadata.driver_price_cents ?? "", 10);
  if (!destination || !Number.isFinite(driverAmountCents) || driverAmountCents <= 0) {
    return { released: false, reason: "missing_transfer_data" };
  }

  const idReserva = metadata.id_reserva || null;
  const currency = String(paymentIntent.currency ?? "eur").toLowerCase();

  // source_transaction vincula la transferencia al cobro: no exige saldo
  // disponible en la plataforma y deja la trazabilidad en Stripe.
  const transfer = await stripe.transfers.create(
    {
      amount: driverAmountCents,
      currency,
      destination,
      source_transaction: charge.id,
      transfer_group: paymentIntent.transfer_group ?? `reserva_${idReserva}`,
      description: `Reserva ${idReserva ?? ""}`.trim(),
      metadata: {
        type: "escrow_release",
        id_reserva: String(idReserva ?? ""),
        payment_intent_id: paymentIntent.id,
      },
    },
    { idempotencyKey: `escrow-release-${paymentIntent.id}` },
  );

  await stripe.paymentIntents.update(paymentIntent.id, {
    metadata: {
      escrow_transfer_id: transfer.id,
      escrow_released_at: new Date().toISOString(),
    },
  });
  await resolveIncidents({
    paymentIntentId: paymentIntent.id,
    types: [INCIDENT_TYPES.DRIVER_TRANSFER_FAILED],
    note: `Transferido al conductor (${transfer.id})`,
  }).catch((err) =>
    console.error(
      "[reservaPaymentService] Error cerrando la incidencia:",
      err?.message ?? err,
    ),
  );

  let receiverUserId = metadata.recipient_user_id || null;
  if (!receiverUserId) {
    const receiver = await prisma.user.findFirst({
      where: { stripe_account: destination },
      select: { id: true },
    });
    receiverUserId = receiver?.id ?? null;
  }

  const commissionCents = parseInt(metadata.platform_fee_cents ?? "", 10);

  if (receiverUserId && idReserva) {
    try {
      await recordReleaseInWallet({
        paymentIntentId: paymentIntent.id,
        idReserva,
        currency,
        receiverUserId,
        driverAmountCents,
        commissionCents,
      });
    } catch (err) {
      // La transferencia ya está hecha en Stripe: no se revierte por un fallo
      // del monedero interno, solo se registra.
      console.error(
        "[reservaPaymentService] Error apuntando la liberación en el monedero:",
        err?.message ?? err,
      );
    }
  }

  try {
    await cacheService.invalidateBalance({
      userId: receiverUserId,
      stripeAccountId: destination,
    });
    if (receiverUserId) {
      sseManager.sendToUser(receiverUserId, "movement.created", {
        type: "reservation_revenue",
        role: "driver",
        amount_cents: driverAmountCents,
        amount_eur: (driverAmountCents / 100).toFixed(2),
        currency,
        id_reserva: idReserva,
        status: "succeeded",
        timestamp: new Date().toISOString(),
      });
      sseManager.sendToUser(receiverUserId, "balance.updated", {
        currency,
        timestamp: new Date().toISOString(),
      });
      notificationsService
        ?.sendPushToUser?.({
          userId: receiverUserId,
          title: "¡Ingreso recibido!",
          body: `Has recibido ${(driverAmountCents / 100).toFixed(2)}€ por tu trayecto.`,
        })
        ?.catch?.(() => {});
    }
  } catch (_) {}

  return { released: true, transfer_id: transfer.id, amount: driverAmountCents };
}

/**
 * Reembolsa una reserva ya cobrada, sea cual sea su modo.
 * - Destination charge: se revierte la transferencia y la comisión.
 * - Custodia sin liberar: reembolso simple (el dinero sigue en la plataforma).
 * - Custodia ya liberada: se revierte la transferencia al conductor y se
 *   reembolsa.
 */
export async function refundReservaPayment(paymentIntent, { reason } = {}) {
  const idempotencyBase = `refund-${paymentIntent.id}`;

  if (!isEscrowPaymentIntent(paymentIntent)) {
    return stripe.refunds.create(
      {
        payment_intent: paymentIntent.id,
        reverse_transfer: true,
        refund_application_fee: true,
        ...(reason ? { reason } : {}),
      },
      { idempotencyKey: idempotencyBase },
    );
  }

  const transferId = paymentIntent.metadata?.escrow_transfer_id;
  if (transferId) {
    await stripe.transfers.createReversal(
      transferId,
      { metadata: { payment_intent_id: paymentIntent.id } },
      { idempotencyKey: `${idempotencyBase}-reversal` },
    );
  }

  return stripe.refunds.create(
    {
      payment_intent: paymentIntent.id,
      ...(reason ? { reason } : {}),
    },
    { idempotencyKey: idempotencyBase },
  );
}

/**
 * Libera la custodia y, si no puede, abre una incidencia: el pasajero ya pagó y
 * el conductor está sin cobrar.
 */
export async function releaseEscrowOrReport(paymentIntentId) {
  // Motivos en los que no hay nada pendiente con el conductor.
  const settled = ["already_released", "not_escrow", "refunded"];
  try {
    const release = await releaseEscrowPayment(paymentIntentId);
    if (!release.released && !settled.includes(release.reason)) {
      await openIncidentSafely({
        paymentIntentId,
        type: INCIDENT_TYPES.DRIVER_TRANSFER_FAILED,
        error: release.reason,
      });
    }
    return release;
  } catch (error) {
    await openIncidentSafely({
      paymentIntentId,
      type: INCIDENT_TYPES.DRIVER_TRANSFER_FAILED,
      error: error?.message ?? String(error),
    });
    throw error;
  }
}

const ESCROW_SEARCH_LOOKBACK_DAYS = 180;
// Una custodia sin fecha de viaje no se libera sola: se avisa pasado este plazo.
const UNKNOWN_TRIP_DATE_ALERT_DAYS = 7;

/**
 * Libera automáticamente las reservas en custodia cuyo viaje ya pasó
 * (hora de salida + margen). Si el trayecto consta como cancelado no se
 * libera: ese dinero debe reembolsarse.
 */
export async function runEscrowReleaseOnce() {
  const since = Math.floor(
    (Date.now() - ESCROW_SEARCH_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) / 1000,
  );
  const results = { released: [], skipped: [], errors: [] };

  const due = [];
  for await (const pi of stripe.paymentIntents.search({
    query: `status:'succeeded' AND metadata['escrow']:'true' AND created>${since}`,
    limit: 100,
  })) {
    if (isEscrowDueForRelease(pi)) {
      due.push(pi);
    } else if (
      !pi.metadata?.trip_date &&
      !pi.metadata?.escrow_transfer_id &&
      Date.now() - pi.created * 1000 >
        UNKNOWN_TRIP_DATE_ALERT_DAYS * 24 * 60 * 60 * 1000
    ) {
      const charge = pi.latest_charge
        ? await stripe.charges.retrieve(String(pi.latest_charge))
        : null;
      if (charge && !charge.refunded) {
        await openIncidentSafely({
          paymentIntentId: pi.id,
          type: INCIDENT_TYPES.DRIVER_TRANSFER_FAILED,
          error: "Cobrado en custodia sin fecha de viaje: no se transfiere solo",
        });
      }
    }
  }

  for (const pi of due) {
    const idReserva = pi.metadata?.id_reserva ?? null;
    try {
      const tripId = pi.metadata?.id_trayecto;
      if (tripId) {
        const trip = await trayectosService.getTripAsService(tripId);
        if (String(trip?.status ?? "").toLowerCase() === "cancelado") {
          results.skipped.push({ payment_intent_id: pi.id, id_reserva: idReserva, reason: "trip_canceled" });
          continue;
        }
      }
      const release = await releaseEscrowOrReport(pi.id);
      (release.released ? results.released : results.skipped).push({
        payment_intent_id: pi.id,
        id_reserva: idReserva,
        ...release,
      });
    } catch (err) {
      console.error(
        `[reservaPaymentService] Error liberando custodia de ${pi.id}:`,
        err?.message ?? err,
      );
      results.errors.push({
        payment_intent_id: pi.id,
        id_reserva: idReserva,
        error: err?.message ?? String(err),
      });
    }
  }

  console.log(
    `[reservaPaymentService] Liberación de custodia: ${results.released.length} liberadas, ${results.skipped.length} omitidas, ${results.errors.length} errores`,
  );
  return results;
}

export const reservaPaymentService = {
  runEscrowReleaseOnce,
  isEscrowPaymentIntent,
  getReservaPaymentMode,
  reservaPaymentIntentOptions,
  reservaPaymentModeMetadata,
  releaseEscrowPayment,
  refundReservaPayment,
};
