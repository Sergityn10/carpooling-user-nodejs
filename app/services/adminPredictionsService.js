import prisma from "../lib/prisma.js";
import {
  PREDICTION_EVENT_KINDS,
  PREDICTION_HORIZON_BUCKETS,
  PREDICTION_MAX_AGE_MS,
  PREDICTION_TARGETS,
} from "../constants/predictions.js";
import { toPredictionDto } from "./eventPredictionService.js";

/**
 * Supervisión de las predicciones para el panel de administración.
 *
 * Todo se resuelve con consultas por lotes (sin N+1): eventos con findMany,
 * apuntados con groupBy y predicciones con findMany + `event_id in`; la última
 * predicción de cada evento se elige en memoria. Ordenar y paginar en memoria
 * basta para cientos o miles de eventos; si crece, se puede pasar a SQL
 * paginado sin cambiar el contrato de la API.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const TARGET = PREDICTION_TARGETS.PARTICIPANTS;
const ACTIVE_SERVICE_STATUSES = ["requested", "approved"];
const PAST_SERVICE_STATUSES = ["requested", "approved", "completed"];

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const round = (x, digits = 2) =>
  x === null || !Number.isFinite(x) ? null : Number(x.toFixed(digits));

export function horizonBucket(days) {
  const d = Number(days);
  for (const b of PREDICTION_HORIZON_BUCKETS) {
    if (d > b.low && d <= b.high) return b.label;
  }
  return PREDICTION_HORIZON_BUCKETS.at(-1).label;
}

function paginate(rows, page = 1, limit = 20) {
  const total = rows.length;
  const start = (page - 1) * limit;
  return {
    data: rows.slice(start, start + limit),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

function matchesQuery(ev, q) {
  if (!q) return true;
  const term = q.trim().toLowerCase();
  if (!term) return true;
  return (
    ev.name.toLowerCase().includes(term) ||
    (ev.organizer?.name ?? "").toLowerCase().includes(term)
  );
}

/**
 * Eventos de plataforma y de servicio con inicio en [from, to], normalizados.
 * El nombre sale de name/title y el organizador de la empresa o la compañía.
 */
async function loadEvents(
  { from, to, kind, serviceStatuses },
  prismaClient,
) {
  const wantPlatform = !kind || kind === PREDICTION_EVENT_KINDS.PLATFORM;
  const wantService = !kind || kind === PREDICTION_EVENT_KINDS.SERVICE;

  const [platform, service] = await Promise.all([
    wantPlatform
      ? prismaClient.platformEvent.findMany({
          where: { start_date: { gt: from, lte: to } },
          select: {
            id: true,
            name: true,
            start_date: true,
            enterprise: { select: { id: true, name: true } },
            company: { select: { id: true, name: true } },
          },
        })
      : [],
    wantService
      ? prismaClient.serviceEvent.findMany({
          where: {
            start_at: { gt: from, lte: to },
            status: { in: serviceStatuses },
          },
          select: {
            id: true,
            title: true,
            start_at: true,
            status: true,
            enterprise: { select: { id: true, name: true } },
          },
        })
      : [],
  ]);

  const organizer = (enterprise, company) =>
    enterprise
      ? { type: "enterprise", id: enterprise.id, name: enterprise.name }
      : company
        ? { type: "company", id: company.id, name: company.name }
        : null;

  return [
    ...platform.map((e) => ({
      id: e.id,
      kind: PREDICTION_EVENT_KINDS.PLATFORM,
      name: e.name ?? "",
      start_at: new Date(e.start_date),
      organizer: organizer(e.enterprise, e.company),
    })),
    ...service.map((e) => ({
      id: e.id,
      kind: PREDICTION_EVENT_KINDS.SERVICE,
      name: e.title ?? "",
      start_at: new Date(e.start_at),
      organizer: organizer(e.enterprise, null),
    })),
  ];
}

/** Apuntados actuales de cada evento: Map<event_id, número>. */
async function countParticipants(events, prismaClient) {
  const platformIds = events
    .filter((e) => e.kind === PREDICTION_EVENT_KINDS.PLATFORM)
    .map((e) => e.id);
  const serviceIds = events
    .filter((e) => e.kind === PREDICTION_EVENT_KINDS.SERVICE)
    .map((e) => e.id);

  const [platform, service] = await Promise.all([
    platformIds.length
      ? prismaClient.eventParticipant.groupBy({
          by: ["event_id"],
          where: { event_id: { in: platformIds } },
          _count: { _all: true },
        })
      : [],
    serviceIds.length
      ? prismaClient.serviceEventParticipant.groupBy({
          by: ["service_event_id"],
          where: { service_event_id: { in: serviceIds } },
          _count: { _all: true },
        })
      : [],
  ]);

  const counts = new Map();
  for (const r of platform) counts.set(r.event_id, r._count._all);
  for (const r of service) counts.set(r.service_event_id, r._count._all);
  return counts;
}

/** Todas las predicciones de participantes de esos eventos, de más nueva a más antigua. */
async function loadPredictions(events, prismaClient) {
  if (!events.length) return [];
  return prismaClient.eventPrediction.findMany({
    where: { event_id: { in: events.map((e) => e.id) }, target: TARGET },
    orderBy: { created_at: "desc" },
  });
}

function groupByEvent(predictions) {
  const byEvent = new Map();
  for (const p of predictions) {
    if (!byEvent.has(p.event_id)) byEvent.set(p.event_id, []);
    byEvent.get(p.event_id).push(p);
  }
  for (const list of byEvent.values()) {
    list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }
  return byEvent;
}

function eventSummary(ev) {
  return {
    event_id: ev.id,
    kind: ev.kind,
    name: ev.name,
    organizer: ev.organizer,
    start_at: ev.start_at.toISOString(),
  };
}

/**
 * Filas (una por predicción emitida antes del inicio) de eventos ya
 * celebrados, con el número real de participantes.
 */
function buildOutcomeRows(events, counts, byEvent) {
  const rows = [];
  for (const ev of events) {
    const actual = counts.get(ev.id) ?? 0;
    const before = (byEvent.get(ev.id) ?? []).filter(
      (p) => new Date(p.created_at) < ev.start_at,
    );
    before.forEach((p, i) => {
      rows.push({
        ...eventSummary(ev),
        actual,
        value: Number(p.value),
        p10: Number(p.p10),
        p90: Number(p.p90),
        horizon_days: Number(p.horizon_days),
        model_type: p.model_type,
        model_version: p.model_version,
        generated_at: new Date(p.created_at).toISOString(),
        // La primera es la más reciente: la "última previsión antes del inicio".
        is_last: i === 0,
      });
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Métricas (función pura)
// ---------------------------------------------------------------------------

function metrics(rows) {
  if (!rows.length) {
    return { n: 0, mae: null, wape: null, coverage: null, bias: null };
  }
  let absErr = 0;
  let signedErr = 0;
  let actualSum = 0;
  let inside = 0;
  for (const r of rows) {
    absErr += Math.abs(r.actual - r.value);
    signedErr += r.value - r.actual;
    actualSum += Math.abs(r.actual);
    if (r.actual >= r.p10 && r.actual <= r.p90) inside += 1;
  }
  return {
    n: rows.length,
    mae: round(absErr / rows.length),
    // WAPE: error absoluto total / total real (igual que prediction-service).
    wape: actualSum > 0 ? round(absErr / actualSum, 4) : null,
    // Cobertura del rango p10–p90: lo ideal es ~0.8.
    coverage: round(inside / rows.length, 4),
    // Sesgo medio (previsto − real): >0 sobreestima, <0 subestima.
    bias: round(signedErr / rows.length),
  };
}

/**
 * Precisión real a partir de filas { event_id, actual, value, p10, p90,
 * horizon_days, model_type, model_version, is_last, ... }.
 *
 * - overall / by_horizon / by_model: todas las predicciones emitidas antes del
 *   inicio (una misma fiesta aporta una fila por cada horizonte en que se predijo).
 * - final: solo la última previsión de cada evento.
 * - worst: los `worstLimit` eventos con mayor error en su última previsión.
 */
export function computeAccuracy(rows, { worstLimit = 10 } = {}) {
  const valid = rows.filter(
    (r) => Number.isFinite(r.actual) && Number.isFinite(r.value),
  );
  const last = valid.filter((r) => r.is_last);

  const by_horizon = PREDICTION_HORIZON_BUCKETS.map((b) => ({
    bucket: b.label,
    ...metrics(valid.filter((r) => horizonBucket(r.horizon_days) === b.label)),
  }));

  const modelGroups = new Map();
  for (const r of valid) {
    const key = `${r.model_type}@${r.model_version}`;
    if (!modelGroups.has(key)) modelGroups.set(key, []);
    modelGroups.get(key).push(r);
  }
  const by_model = [...modelGroups.values()]
    .map((list) => ({
      model_type: list[0].model_type,
      model_version: list[0].model_version,
      ...metrics(list),
    }))
    .sort((a, b) => b.n - a.n);

  const worst = last
    .map((r) => ({
      event_id: r.event_id,
      kind: r.kind,
      name: r.name,
      organizer: r.organizer ?? null,
      start_at: r.start_at,
      actual: r.actual,
      predicted: Math.round(r.value),
      p10: Math.round(r.p10),
      p90: Math.round(r.p90),
      abs_error: round(Math.abs(r.actual - r.value)),
      in_range: r.actual >= r.p10 && r.actual <= r.p90,
      horizon_days: round(r.horizon_days),
      model_type: r.model_type,
      model_version: r.model_version,
    }))
    .sort((a, b) => b.abs_error - a.abs_error)
    .slice(0, worstLimit);

  return {
    n_events: new Set(valid.map((r) => r.event_id)).size,
    n_predictions: valid.length,
    overall: metrics(valid),
    final: metrics(last),
    by_horizon,
    by_model,
    worst,
  };
}

// ---------------------------------------------------------------------------
// Listados
// ---------------------------------------------------------------------------

/** Eventos próximos con su última predicción, de más cercano a más lejano. */
export async function listUpcomingPredictions(
  { days = 60, kind, q, page = 1, limit = 20 } = {},
  {
    prismaClient = prisma,
    now = new Date(),
    maxAgeMs = PREDICTION_MAX_AGE_MS,
  } = {},
) {
  const to = new Date(now.getTime() + days * DAY_MS);
  const events = (
    await loadEvents(
      { from: now, to, kind, serviceStatuses: ACTIVE_SERVICE_STATUSES },
      prismaClient,
    )
  ).filter((ev) => matchesQuery(ev, q));

  const [counts, predictions] = await Promise.all([
    countParticipants(events, prismaClient),
    loadPredictions(events, prismaClient),
  ]);
  const byEvent = groupByEvent(predictions);

  const rows = events
    .sort((a, b) => a.start_at - b.start_at)
    .map((ev) => {
      const latest = byEvent.get(ev.id)?.[0] ?? null;
      const ageMs = latest
        ? now.getTime() - new Date(latest.created_at).getTime()
        : null;
      return {
        ...eventSummary(ev),
        days_until: round((ev.start_at - now) / DAY_MS, 1),
        current: counts.get(ev.id) ?? 0,
        prediction: latest
          ? toPredictionDto(latest, { stale: ageMs >= maxAgeMs })
          : null,
        age_hours: ageMs === null ? null : round(ageMs / (60 * 60 * 1000), 1),
      };
    });

  return paginate(rows, page, limit);
}

/**
 * Eventos ya celebrados (inicio en los últimos `days` días) que tuvieron al
 * menos una predicción antes de empezar, del más reciente al más antiguo.
 */
export async function listPastPredictions(
  { days = 60, kind, q, page = 1, limit = 20 } = {},
  { prismaClient = prisma, now = new Date() } = {},
) {
  const from = new Date(now.getTime() - days * DAY_MS);
  const events = (
    await loadEvents(
      { from, to: now, kind, serviceStatuses: PAST_SERVICE_STATUSES },
      prismaClient,
    )
  ).filter((ev) => matchesQuery(ev, q));

  const [counts, predictions] = await Promise.all([
    countParticipants(events, prismaClient),
    loadPredictions(events, prismaClient),
  ]);
  const outcome = buildOutcomeRows(events, counts, groupByEvent(predictions));

  const rows = outcome
    .filter((r) => r.is_last)
    .sort((a, b) => new Date(b.start_at) - new Date(a.start_at))
    .map((r) => ({
      event_id: r.event_id,
      kind: r.kind,
      name: r.name,
      organizer: r.organizer,
      start_at: r.start_at,
      actual: r.actual,
      predicted: Math.round(r.value),
      p10: Math.round(r.p10),
      p90: Math.round(r.p90),
      abs_error: round(Math.abs(r.actual - r.value)),
      in_range: r.actual >= r.p10 && r.actual <= r.p90,
      horizon_days: round(r.horizon_days),
      model_type: r.model_type,
      model_version: r.model_version,
      generated_at: r.generated_at,
    }));

  return paginate(rows, page, limit);
}

/** Informe de precisión real de los eventos celebrados en los últimos `days` días. */
export async function getAccuracyReport(
  { days = 90 } = {},
  { prismaClient = prisma, now = new Date() } = {},
) {
  const from = new Date(now.getTime() - days * DAY_MS);
  const events = await loadEvents(
    { from, to: now, serviceStatuses: PAST_SERVICE_STATUSES },
    prismaClient,
  );
  const [counts, predictions] = await Promise.all([
    countParticipants(events, prismaClient),
    loadPredictions(events, prismaClient),
  ]);
  const rows = buildOutcomeRows(events, counts, groupByEvent(predictions));
  return {
    days,
    from: from.toISOString(),
    to: now.toISOString(),
    ...computeAccuracy(rows),
  };
}

export const adminPredictionsService = {
  listUpcomingPredictions,
  listPastPredictions,
  getAccuracyReport,
  computeAccuracy,
  horizonBucket,
};
export default adminPredictionsService;
