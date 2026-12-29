import prisma from "../lib/prisma.js";
import {
  ACTIVE_INCIDENT_STATUSES,
  INCIDENT_STATUS,
  INCIDENT_TYPES,
} from "../constants/payments.js";

const truncate = (text, max = 500) =>
  text === null || text === undefined ? null : String(text).slice(0, max);

/**
 * Tipos que pueden repetirse tras resolverse. Los demás describen un hecho único
 * del pago, y un aviso atrasado no debe volver a abrirlos.
 */
const REOPENABLE_TYPES = new Set([
  INCIDENT_TYPES.CAPTURE_FAILED,
  INCIDENT_TYPES.PAYMENT_FAILED,
  INCIDENT_TYPES.DRIVER_TRANSFER_FAILED,
]);

/** Quién paga, quién cobra y de qué viaje, según los metadatos de Stripe. */
export function partiesFromPaymentIntent(paymentIntent) {
  const metadata = paymentIntent?.metadata ?? {};
  return {
    payer_user_id: metadata.id_user || metadata.userId || undefined,
    recipient_user_id: metadata.recipient_user_id || undefined,
    id_trayecto: metadata.id_trayecto || undefined,
  };
}

/**
 * Abre una incidencia, o actualiza la existente. Idempotente por (pago, tipo).
 * Nunca reabre una que un admin cerró.
 */
export async function openIncident({
  paymentIntentId,
  type,
  error = null,
  idReserva = null,
  idTrayecto = null,
  payerUserId = null,
}) {
  if (!paymentIntentId || !type) return null;
  const key = { payment_intent_id: String(paymentIntentId), type };
  const lastError = truncate(error);

  const existing = await prisma.paymentIncident.findUnique({
    where: { payment_intent_id_type: key },
  });
  if (existing) {
    const reopen =
      existing.status === INCIDENT_STATUS.RESOLVED && REOPENABLE_TYPES.has(type);
    const active = ACTIVE_INCIDENT_STATUSES.includes(existing.status);
    if (!reopen && !active) return existing;
    return prisma.paymentIncident.update({
      where: { id: existing.id },
      data: {
        ...(lastError ? { last_error: lastError } : {}),
        ...(reopen
          ? { status: INCIDENT_STATUS.OPEN, resolved_at: null, resolution_note: null }
          : {}),
      },
    });
  }

  const payment = await prisma.paymentIntent.findUnique({
    where: { stripe_payment_id: key.payment_intent_id },
  });
  try {
    return await prisma.paymentIncident.create({
      data: {
        ...key,
        id_reserva: payment?.id_reserva ?? idReserva,
        id_trayecto: payment?.id_trayecto ?? idTrayecto,
        payer_user_id: payment?.payer_user_id ?? payerUserId,
        recipient_user_id: payment?.recipient_user_id ?? null,
        amount: payment?.amount ?? 0,
        currency: payment?.currency ?? "eur",
        last_error: lastError,
      },
    });
  } catch (err) {
    // Otro proceso la creó a la vez: ya está abierta.
    if (err?.code === "P2002") {
      return prisma.paymentIncident.findUnique({
        where: { payment_intent_id_type: key },
      });
    }
    throw err;
  }
}

/** Cierra las incidencias activas de un pago que ya se han solucionado. */
export async function resolveIncidents({ paymentIntentId, types, note }) {
  if (!paymentIntentId) return 0;
  const { count } = await prisma.paymentIncident.updateMany({
    where: {
      payment_intent_id: String(paymentIntentId),
      type: { in: types },
      status: { in: ACTIVE_INCIDENT_STATUSES },
    },
    data: {
      status: INCIDENT_STATUS.RESOLVED,
      resolution_note: truncate(note),
      resolved_at: new Date(),
    },
  });
  return count;
}

/** Cierra la deuda original cuando se paga su enlace de recobro. */
export async function resolveRecovery({ incidentId, recoveryPaymentIntentId }) {
  if (!incidentId) return 0;
  const { count } = await prisma.paymentIncident.updateMany({
    where: { id: String(incidentId), status: { not: INCIDENT_STATUS.RESOLVED } },
    data: {
      status: INCIDENT_STATUS.RESOLVED,
      recovery_payment_intent_id: recoveryPaymentIntentId,
      resolution_note: "Pagado con el enlace de recobro",
      resolved_at: new Date(),
    },
  });
  return count;
}

/** El enlace caducó sin pagarse: la deuda vuelve a requerir atención. */
export async function reopenExpiredRecovery(checkoutSessionId) {
  const { count } = await prisma.paymentIncident.updateMany({
    where: {
      recovery_checkout_session_id: String(checkoutSessionId),
      status: INCIDENT_STATUS.AWAITING_PAYMENT,
    },
    data: { status: INCIDENT_STATUS.OPEN, last_error: "El enlace de pago caducó sin pagarse" },
  });
  return count;
}

export async function hasActiveIncident(paymentIntentId, types) {
  const count = await prisma.paymentIncident.count({
    where: {
      payment_intent_id: String(paymentIntentId),
      type: { in: types },
      status: { in: ACTIVE_INCIDENT_STATUSES },
    },
  });
  return count > 0;
}

/** Variante para flujos de cobro: un fallo al anotar no debe interrumpirlos. */
export async function openIncidentSafely(params) {
  try {
    return await openIncident(params);
  } catch (error) {
    console.error(
      `[paymentIncidents] No se pudo abrir ${params?.type} de ${params?.paymentIntentId}:`,
      error?.message ?? error,
    );
    return null;
  }
}
