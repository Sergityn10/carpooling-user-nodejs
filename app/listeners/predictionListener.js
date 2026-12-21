import rabbitmqConsumer from "../lib/rabbitmqConsumer.js";
import {
  refreshPrediction,
  resolveEventRef,
} from "../services/eventPredictionService.js";

/**
 * Calcula la primera predicción de participantes cuando se crea un evento.
 *
 * Nunca lanza: comparte cola con otros listeners (alertas) y un fallo aquí no
 * debe provocar el nack del mensaje. Si falla, la predicción se calculará
 * bajo demanda o en el refresco periódico.
 */

export const PREDICTION_ROUTING_KEYS = Object.freeze({
  PLATFORM_CREATED: "platform_event.created",
  SERVICE_CREATED: "enterprise_service_event.created",
});

const LOG = "[PredictionListener]";

export function messageToEventId(routingKey, message) {
  const data = message?.data ?? {};
  if (routingKey === PREDICTION_ROUTING_KEYS.PLATFORM_CREATED) return data.event_id ?? null;
  if (routingKey === PREDICTION_ROUTING_KEYS.SERVICE_CREATED) return data.service_event_id ?? null;
  return null;
}

export async function handleEventCreated(eventId, deps = {}) {
  if (!eventId) return { skipped: true, reason: "invalid_ref" };
  try {
    const ref = await resolveEventRef(eventId, deps);
    if (!ref) return { skipped: true, reason: "not_found" };
    const row = await refreshPrediction(ref, deps);
    return row ? { skipped: false, value: row.value } : { skipped: true, reason: "service_unavailable" };
  } catch (error) {
    console.error(`${LOG} Error prediciendo ${eventId}:`, error?.message ?? error);
    return { skipped: true, reason: "error" };
  }
}

let started = false;

export async function start() {
  if (started) return;
  started = true;
  for (const routingKey of Object.values(PREDICTION_ROUTING_KEYS)) {
    await rabbitmqConsumer.subscribe(routingKey, (message) =>
      handleEventCreated(messageToEventId(routingKey, message)),
    );
  }
  console.log(`${LOG} Suscrito a creación de eventos`);
}

export const predictionListener = { start, handleEventCreated, messageToEventId };
