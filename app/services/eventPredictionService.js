import prisma from "../lib/prisma.js";
import { predictionsClient } from "./predictionsClient.js";
import {
  PARTICIPATION_ACTIONS,
  PREDICTION_EVENT_KINDS,
  PREDICTION_MAX_AGE_MS,
  PREDICTION_MEMBER_ROLES,
  PREDICTION_REFRESH_BATCH,
  PREDICTION_REFRESH_INTERVAL_MS,
  PREDICTION_REFRESH_WINDOW_DAYS,
  PREDICTION_TARGETS,
} from "../constants/predictions.js";

/**
 * Predicciones de eventos (hoy: nº de participantes).
 *
 * carpooling-user no calcula nada: pide la predicción a prediction-service y
 * la guarda en `event_predictions`, que actúa de caché (PREDICTION_MAX_AGE_MS)
 * y de histórico para medir el error del modelo cuando el evento termina.
 */

const LOG = "[eventPredictionService]";
const inFlight = new Map();

/** Localiza el evento (de plataforma o de servicio) y su empresa organizadora. */
export async function resolveEventRef(eventId, { prismaClient = prisma } = {}) {
  const platform = await prismaClient.platformEvent.findUnique({
    where: { id: eventId },
    select: { id: true, enterprise_id: true, start_date: true },
  });
  if (platform) {
    return {
      id: platform.id,
      kind: PREDICTION_EVENT_KINDS.PLATFORM,
      enterpriseId: platform.enterprise_id ?? null,
      startAt: platform.start_date,
    };
  }
  const service = await prismaClient.serviceEvent.findUnique({
    where: { id: eventId },
    select: { id: true, enterprise_id: true, start_at: true },
  });
  if (service) {
    return {
      id: service.id,
      kind: PREDICTION_EVENT_KINDS.SERVICE,
      enterpriseId: service.enterprise_id,
      startAt: service.start_at,
    };
  }
  return null;
}

/**
 * ¿Puede este solicitante ver la previsión? Admin de la plataforma, la cuenta
 * de la empresa organizadora o un miembro ADMIN/MANAGER activo de esa empresa.
 */
export async function canViewEventPrediction(
  { user, enterprise, ref },
  { prismaClient = prisma } = {},
) {
  if (user?.role?.name === "admin") return true;
  if (!ref?.enterpriseId) return false;
  if (enterprise?.id && enterprise.id === ref.enterpriseId) return true;
  if (!user?.id) return false;
  const membership = await prismaClient.enterpriseMember.findFirst({
    where: {
      enterprise_id: ref.enterpriseId,
      user_id: user.id,
      status: "ACTIVE",
      role: { in: [...PREDICTION_MEMBER_ROLES] },
    },
    select: { id: true },
  });
  return Boolean(membership);
}

export function toPredictionDto(row, { stale = false } = {}) {
  if (!row) return null;
  return {
    target: row.target,
    event_id: row.event_id,
    event_kind: row.event_kind,
    value: Math.round(row.value),
    p10: Math.round(row.p10),
    p90: Math.round(row.p90),
    raw_value: row.value,
    current: row.current_participants,
    horizon_days: row.horizon_days,
    model_type: row.model_type,
    model_version: row.model_version,
    generated_at: row.created_at,
    stale,
  };
}

function latestPrediction(ref, target, prismaClient) {
  return prismaClient.eventPrediction.findFirst({
    where: { event_id: ref.id, target },
    orderBy: { created_at: "desc" },
  });
}

/** Pide una predicción nueva y la guarda. Devuelve la fila o null si el servicio falla. */
export async function refreshPrediction(
  ref,
  {
    target = PREDICTION_TARGETS.PARTICIPANTS,
    prismaClient = prisma,
    client = predictionsClient,
  } = {},
) {
  const key = `${target}:${ref.id}`;
  if (inFlight.has(key)) return inFlight.get(key);

  const task = (async () => {
    const result = await client.predict(target, {
      eventId: ref.id,
      kind: ref.kind,
    });
    if (!result || !Number.isFinite(Number(result.value))) return null;
    return prismaClient.eventPrediction.create({
      data: {
        event_id: ref.id,
        event_kind: ref.kind,
        target,
        horizon_days: Number(result.horizon_days ?? 0),
        value: Number(result.value),
        p10: Number(result.p10 ?? result.value),
        p90: Number(result.p90 ?? result.value),
        current_participants: Number(result.current ?? 0),
        model_type: String(result.model_type ?? "unknown"),
        model_version: String(result.model_version ?? "unknown"),
      },
    });
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, task);
  return task;
}

/**
 * Predicción de participantes con caché en BD:
 * - reciente (< maxAgeMs) → se devuelve sin llamar al servicio;
 * - antigua o inexistente → se pide otra;
 * - si el servicio falla → la última guardada con stale: true (o null).
 */
export async function getParticipantsPrediction(
  ref,
  {
    prismaClient = prisma,
    client = predictionsClient,
    now = new Date(),
    maxAgeMs = PREDICTION_MAX_AGE_MS,
  } = {},
) {
  const target = PREDICTION_TARGETS.PARTICIPANTS;
  const latest = await latestPrediction(ref, target, prismaClient);
  const started = ref.startAt && new Date(ref.startAt) <= now;
  const fresh =
    latest && now.getTime() - new Date(latest.created_at).getTime() < maxAgeMs;
  // Si el evento ya empezó, la última predicción previa es la que vale.
  if (latest && (fresh || started)) return toPredictionDto(latest);

  const created = await refreshPrediction(ref, {
    target,
    prismaClient,
    client,
  });
  if (created) return toPredictionDto(created);
  return latest ? toPredictionDto(latest, { stale: true }) : null;
}

/** Registra un alta/baja con fecha. No debe romper el flujo de join/leave. */
export async function recordParticipation(
  { eventId, kind, userId, action },
  { prismaClient = prisma } = {},
) {
  if (!Object.values(PARTICIPATION_ACTIONS).includes(action)) return;
  try {
    await prismaClient.eventParticipationLog.create({
      data: { event_id: eventId, event_kind: kind, user_id: userId, action },
    });
  } catch (error) {
    console.error(`${LOG} No se pudo registrar ${action}:`, error?.message ?? error);
  }
}

/** Refresca las predicciones antiguas de los eventos de los próximos días. */
export async function refreshUpcomingPredictions({
  prismaClient = prisma,
  client = predictionsClient,
  now = new Date(),
  windowDays = PREDICTION_REFRESH_WINDOW_DAYS,
  maxAgeMs = PREDICTION_MAX_AGE_MS,
  limit = PREDICTION_REFRESH_BATCH,
} = {}) {
  const until = new Date(now.getTime() + windowDays * 24 * 60 * 60 * 1000);
  const [platform, service] = await Promise.all([
    prismaClient.platformEvent.findMany({
      where: { start_date: { gt: now, lte: until } },
      select: { id: true, enterprise_id: true, start_date: true },
      orderBy: { start_date: "asc" },
      take: limit,
    }),
    prismaClient.serviceEvent.findMany({
      where: {
        start_at: { gt: now, lte: until },
        status: { in: ["requested", "approved"] },
      },
      select: { id: true, enterprise_id: true, start_at: true },
      orderBy: { start_at: "asc" },
      take: limit,
    }),
  ]);
  const refs = [
    ...platform.map((e) => ({
      id: e.id,
      kind: PREDICTION_EVENT_KINDS.PLATFORM,
      enterpriseId: e.enterprise_id ?? null,
      startAt: e.start_date,
    })),
    ...service.map((e) => ({
      id: e.id,
      kind: PREDICTION_EVENT_KINDS.SERVICE,
      enterpriseId: e.enterprise_id,
      startAt: e.start_at,
    })),
  ].slice(0, limit);
  if (!refs.length) return { checked: 0, refreshed: 0, failed: 0 };

  const recent = await prismaClient.eventPrediction.findMany({
    where: {
      event_id: { in: refs.map((r) => r.id) },
      target: PREDICTION_TARGETS.PARTICIPANTS,
      created_at: { gte: new Date(now.getTime() - maxAgeMs) },
    },
    select: { event_id: true },
  });
  const freshIds = new Set(recent.map((r) => r.event_id));

  let refreshed = 0;
  let failed = 0;
  // Secuencial: el servicio de predicción es CPU-bound y no hay prisa.
  for (const ref of refs) {
    if (freshIds.has(ref.id)) continue;
    const row = await refreshPrediction(ref, { prismaClient, client });
    if (row) refreshed += 1;
    else failed += 1;
  }
  return { checked: refs.length, refreshed, failed };
}

let refreshTimer = null;

export function startPredictionRefreshJob({
  intervalMs = PREDICTION_REFRESH_INTERVAL_MS,
} = {}) {
  if (process.env.PREDICTIONS_REFRESH_ENABLED === "false") {
    console.log(`${LOG} Refresco periódico desactivado`);
    return;
  }
  if (refreshTimer) clearInterval(refreshTimer);
  const run = () =>
    refreshUpcomingPredictions()
      .then((r) => {
        if (r.checked) {
          console.log(
            `${LOG} Refresco: ${r.refreshed} actualizadas, ${r.failed} fallidas de ${r.checked}`,
          );
        }
      })
      .catch((err) =>
        console.error(`${LOG} Error en refresco:`, err?.message ?? err),
      );
  // Primera pasada diferida para no retrasar el arranque.
  setTimeout(run, 60_000).unref?.();
  refreshTimer = setInterval(run, intervalMs);
  refreshTimer.unref?.();
}

export const eventPredictionService = {
  resolveEventRef,
  canViewEventPrediction,
  getParticipantsPrediction,
  refreshPrediction,
  recordParticipation,
  refreshUpcomingPredictions,
  startPredictionRefreshJob,
  toPredictionDto,
};
