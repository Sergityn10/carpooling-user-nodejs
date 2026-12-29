import rabbitmqConsumer from "../lib/rabbitmqConsumer.js";
import { INCIDENT_TYPE_VALUES } from "../constants/payments.js";
import { openIncident } from "../services/paymentIncidentsService.js";
import { releaseEscrowOrReport } from "../services/reservaPaymentService.js";

/**
 * Avisos de ms-trayectos sobre el cobro de las reservas. Trayectos sabe si el
 * viaje se hizo; este servicio, qué ha pasado con el dinero.
 *
 * Nunca lanza: comparte cola con otros listeners y un nack descartaría el mensaje.
 */
export const PAYMENT_ISSUE_KEY = "reserva.payment.issue";
export const PAYMENT_RELEASE_KEY = "reserva.payment.release";

const LOG = "[PaymentIssueListener]";

export async function handlePaymentIssue(message) {
  const data = message?.data ?? {};
  if (!data.payment_intent_id || !INCIDENT_TYPE_VALUES.includes(data.type)) {
    console.warn(`${LOG} Aviso ignorado:`, data.type, data.id_reserva);
    return null;
  }
  try {
    return await openIncident({
      paymentIntentId: data.payment_intent_id,
      type: data.type,
      error: data.error,
      idReserva: data.id_reserva,
      idTrayecto: data.id_trayecto,
      payerUserId: data.user_id,
    });
  } catch (error) {
    console.error(`${LOG} Error abriendo incidencia:`, error?.message ?? error);
    return null;
  }
}

/** Viaje terminado con el pago en custodia: transferir al conductor. */
export async function handlePaymentRelease(message) {
  const paymentIntentId = message?.data?.payment_intent_id;
  if (!paymentIntentId) return null;
  try {
    return await releaseEscrowOrReport(paymentIntentId);
  } catch (error) {
    // Ya queda como incidencia; además lo reintenta el proceso periódico.
    console.error(`${LOG} Error liberando ${paymentIntentId}:`, error?.message ?? error);
    return null;
  }
}

export const paymentIssueListener = {
  async start() {
    await rabbitmqConsumer.subscribe(PAYMENT_ISSUE_KEY, handlePaymentIssue);
    await rabbitmqConsumer.subscribe(PAYMENT_RELEASE_KEY, handlePaymentRelease);
  },
};
