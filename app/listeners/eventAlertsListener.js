import prisma from "../lib/prisma.js";
import rabbitmqConsumer from "../lib/rabbitmqConsumer.js";
import {
  loadEventForAlerts,
  processEventAlertMatches,
} from "../services/eventAlerts/eventAlertsMatcherService.js";
import {
  EVENT_KINDS,
  VISIBLE_SERVICE_EVENT_STATUSES,
} from "../constants/eventAlerts.js";

/**
 * Listener de alertas de eventos (patrón Observer sobre RabbitMQ).
 *
 * Escucha la publicación de eventos y dispara el matcher fuera del ciclo
 * de la petición HTTP. La tabla `event_alert_dispatches` garantiza que cada
 * evento avise una sola vez aunque el mensaje se reentregue o el evento pase
 * de borrador a publicado varias veces.
 */

export const EVENT_ALERT_ROUTING_KEYS = Object.freeze({
  PLATFORM_CREATED: "platform_event.created",
  SERVICE_CREATED: "enterprise_service_event.created",
  SERVICE_UPDATED: "enterprise_service_event.updated",
});

const LOG = "[EventAlertsListener]";

function isUniqueViolation(error) {
  return error?.code === "P2002";
}

/**
 * Procesa la publicación de un evento. Exportada para tests y para el
 * fallback en proceso cuando RabbitMQ no está disponible.
 *
 * @param {{ kind: string, eventId: string, excludeUserId?: string|null }} ref
 * @param {object} [deps]
 */
export async function handleEventPublished(ref, deps = {}) {
  const { prismaClient = prisma, ...matcherDeps } = deps;
  const { kind, eventId, excludeUserId = null } = ref ?? {};

  if (!eventId || !Object.values(EVENT_KINDS).includes(kind)) {
    console.warn(`${LOG} Referencia de evento inválida, se omite`, ref);
    return { skipped: true, reason: "invalid_ref" };
  }

  const event = await loadEventForAlerts(kind, eventId, prismaClient);
  if (!event) {
    console.warn(`${LOG} Evento ${kind}:${eventId} no encontrado, se omite`);
    return { skipped: true, reason: "not_found" };
  }

  if (
    kind === EVENT_KINDS.SERVICE &&
    !VISIBLE_SERVICE_EVENT_STATUSES.includes(event.status)
  ) {
    return { skipped: true, reason: "not_visible" };
  }

  // Reserva idempotente: si ya existe, otro mensaje lo procesó antes
  try {
    await prismaClient.eventAlertDispatch.create({
      data: { event_id: event.id, event_type: kind },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return { skipped: true, reason: "already_dispatched" };
    }
    throw error;
  }

  let result;
  try {
    result = await processEventAlertMatches(event, {
      prismaClient,
      excludeUserId,
      ...matcherDeps,
    });
  } catch (error) {
    // Liberar la reserva para que un reintento pueda volver a procesarlo
    await prismaClient.eventAlertDispatch
      .delete({ where: { event_id: event.id } })
      .catch(() => {});
    throw error;
  }

  if (result.chunksPublished > 0 && result.failures === result.chunksPublished) {
    await prismaClient.eventAlertDispatch
      .delete({ where: { event_id: event.id } })
      .catch(() => {});
    throw new Error(
      `No se pudo entregar ningún bloque de alertas para ${kind}:${event.id}`,
    );
  }

  await prismaClient.eventAlertDispatch
    .update({
      where: { event_id: event.id },
      data: { recipients: result.matchedCount },
    })
    .catch(() => {});

  console.log(
    `${LOG} ${kind}:${event.id} → ${result.matchedCount} usuarios en ${result.chunksPublished} bloques` +
      (result.fallbacks ? ` (${result.fallbacks} vía HTTP)` : ""),
  );
  return { skipped: false, ...result };
}

/**
 * Traduce un mensaje de RabbitMQ (envelope { event, data }) a la referencia del evento.
 * Devuelve null si el mensaje no debe disparar alertas.
 */
export function messageToEventRef(routingKey, message) {
  const data = message?.data ?? {};
  switch (routingKey) {
    case EVENT_ALERT_ROUTING_KEYS.PLATFORM_CREATED:
      return {
        kind: EVENT_KINDS.PLATFORM,
        eventId: data.event_id,
        excludeUserId: data.created_by ?? null,
      };
    case EVENT_ALERT_ROUTING_KEYS.SERVICE_CREATED:
      return { kind: EVENT_KINDS.SERVICE, eventId: data.service_event_id };
    case EVENT_ALERT_ROUTING_KEYS.SERVICE_UPDATED:
      // Solo interesa la transición a un estado publicado (p. ej. draft → requested)
      return VISIBLE_SERVICE_EVENT_STATUSES.includes(data.status)
        ? { kind: EVENT_KINDS.SERVICE, eventId: data.service_event_id }
        : null;
    default:
      return null;
  }
}

function makeHandler(routingKey) {
  return async (message) => {
    const ref = messageToEventRef(routingKey, message);
    if (!ref) return;
    try {
      await handleEventPublished(ref);
    } catch (error) {
      console.error(
        `${LOG} Error procesando ${routingKey}:`,
        error?.message ?? error,
      );
      throw error; // el consumidor hace nack
    }
  };
}

let started = false;

export async function start() {
  if (started) return;
  started = true;
  for (const routingKey of Object.values(EVENT_ALERT_ROUTING_KEYS)) {
    await rabbitmqConsumer.subscribe(routingKey, makeHandler(routingKey));
  }
  console.log(`${LOG} Suscrito a eventos de publicación`);
}

export const eventAlertsListener = { start, handleEventPublished, messageToEventRef };
