import prisma from "../../lib/prisma.js";
import rabbitmq from "../../lib/rabbitmq.js";
import { notificationsService } from "../notificationsService.js";
import { GeoPoint } from "../../utils/geoPoint.js";
import {
  EVENT_ALERT_TYPES,
  EVENT_ALERT_REASONS,
  REASON_PRIORITY,
  EVENT_ALERT_MATCHED,
  EVENT_ALERT_NOTIFICATION_TYPE,
  EVENT_ALERT_CHANNELS,
  EVENT_ALERT_MAX_BATCH,
  EVENT_KINDS,
  ENTERPRISE_ALERTS_PREF_KEY,
} from "../../constants/eventAlerts.js";

/**
 * Matcher de alertas de eventos.
 *
 * Para un evento recién publicado calcula, con el mínimo de consultas, qué
 * usuarios deben ser avisados y por qué motivo, y publica `event.alert.matched`
 * en bloques para carpooling-notifications (con fallback HTTP batch).
 *
 * Consultas por evento (independientemente del nº de alertas guardadas):
 *   1. carga del evento
 *   2. EventAlert con un único OR indexado (TAG | ORGANIZER | ZONE-bbox)
 *   3. miembros activos de la empresa organizadora (si la hay)
 *   4. opt-outs de avisos de empresa (si la hay)
 */

const ORG_NAME = { select: { id: true, name: true } };

// ---------------------------------------------------------------------------
// Carga y normalización del evento
// ---------------------------------------------------------------------------

/**
 * @returns {Promise<null | {
 *   id: string, kind: string, name: string, startDate: Date, city: string|null,
 *   lat: number|null, lng: number|null, tags: {id:number,name:string}[],
 *   companyId: string|null, enterpriseId: string|null, organizerName: string|null,
 *   status: string|null
 * }>}
 */
export async function loadEventForAlerts(kind, eventId, prismaClient = prisma) {
  if (kind === EVENT_KINDS.PLATFORM) {
    const pe = await prismaClient.platformEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        name: true,
        start_date: true,
        latitude: true,
        longitude: true,
        company_id: true,
        enterprise_id: true,
        company: ORG_NAME,
        enterprise: ORG_NAME,
        tags: { select: { tag: { select: { id: true, name: true } } } },
      },
    });
    if (!pe) return null;
    return {
      id: pe.id,
      kind,
      name: pe.name,
      startDate: pe.start_date,
      city: null,
      lat: pe.latitude != null ? Number(pe.latitude) : null,
      lng: pe.longitude != null ? Number(pe.longitude) : null,
      tags: pe.tags.map((t) => t.tag),
      companyId: pe.company_id,
      enterpriseId: pe.enterprise_id,
      organizerName: pe.company?.name ?? pe.enterprise?.name ?? null,
      status: null,
    };
  }

  if (kind === EVENT_KINDS.SERVICE) {
    const se = await prismaClient.serviceEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        start_at: true,
        city: true,
        latitude: true,
        longitude: true,
        status: true,
        visibility: true,
        enterprise_id: true,
        enterprise: ORG_NAME,
      },
    });
    // Un evento privado no debe notificarse a usuarios con alertas de zona u organizador
    if (!se || se.visibility === "PRIVATE") return null;
    return {
      id: se.id,
      kind,
      name: se.title,
      startDate: se.start_at,
      city: se.city ?? null,
      lat: se.latitude != null ? Number(se.latitude) : null,
      lng: se.longitude != null ? Number(se.longitude) : null,
      tags: [],
      companyId: null,
      enterpriseId: se.enterprise_id,
      organizerName: se.enterprise?.name ?? null,
      status: se.status,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Cálculo de destinatarios
// ---------------------------------------------------------------------------

/**
 * Construye el OR de la consulta única sobre event_alerts.
 * Devuelve [] si el evento no tiene ningún criterio comparable.
 */
export function buildAlertOrFilters(event) {
  const filters = [];

  const tagIds = (event.tags ?? []).map((t) => t.id).filter(Boolean);
  if (tagIds.length > 0) {
    filters.push({ type: EVENT_ALERT_TYPES.TAG, tag_id: { in: tagIds } });
  }

  const organizerIds = [event.companyId, event.enterpriseId].filter(Boolean);
  if (organizerIds.length > 0) {
    filters.push({
      type: EVENT_ALERT_TYPES.ORGANIZER,
      organizer_id: { in: organizerIds },
    });
  }

  if (event.lat != null && event.lng != null) {
    // Prefiltro por bbox precalculado: comparaciones de rango sobre índice
    filters.push({
      type: EVENT_ALERT_TYPES.ZONE,
      min_lat: { lte: event.lat },
      max_lat: { gte: event.lat },
      min_lng: { lte: event.lng },
      max_lng: { gte: event.lng },
    });
  }

  return filters;
}

/**
 * Traduce una fila de alerta a { reason, detail }, o null si no coincide
 * realmente (p. ej. está dentro del bbox pero fuera del radio exacto).
 */
export function resolveAlertMatch(alert, event) {
  switch (alert.type) {
    case EVENT_ALERT_TYPES.TAG: {
      const tag = (event.tags ?? []).find((t) => t.id === alert.tag_id);
      return tag
        ? { reason: EVENT_ALERT_REASONS.TAG, detail: tag.name }
        : null;
    }
    case EVENT_ALERT_TYPES.ORGANIZER:
      return alert.organizer_id === event.companyId ||
        alert.organizer_id === event.enterpriseId
        ? {
            reason: EVENT_ALERT_REASONS.ORGANIZER,
            detail: event.organizerName ?? alert.label ?? "",
          }
        : null;
    case EVENT_ALERT_TYPES.ZONE: {
      if (event.lat == null || event.lng == null) return null;
      if (alert.center_lat == null || alert.center_lng == null) return null;
      const center = new GeoPoint(
        Number(alert.center_lat),
        Number(alert.center_lng),
      );
      const distance = center.distanceTo({ lat: event.lat, lng: event.lng });
      return distance <= Number(alert.radius_km)
        ? {
            reason: EVENT_ALERT_REASONS.ZONE,
            detail: alert.label ?? event.city ?? "",
          }
        : null;
    }
    default:
      return null;
  }
}

/** Se queda con el motivo de mayor prioridad para cada usuario. */
function assignReason(recipients, userId, match) {
  const current = recipients.get(userId);
  if (
    !current ||
    REASON_PRIORITY[match.reason] > REASON_PRIORITY[current.reason]
  ) {
    recipients.set(userId, match);
  }
}

async function findEnterpriseRecipients(enterpriseId, prismaClient) {
  const memberFilter = {
    enterpriseMemberships: {
      some: { enterprise_id: enterpriseId, status: "ACTIVE" },
    },
  };

  const [members, optOuts] = await Promise.all([
    prismaClient.enterpriseMember.findMany({
      where: { enterprise_id: enterpriseId, status: "ACTIVE" },
      select: { user_id: true },
    }),
    prismaClient.userPreference.findMany({
      where: {
        pref_key: ENTERPRISE_ALERTS_PREF_KEY,
        value: "0",
        user: memberFilter,
      },
      select: { user_id: true },
    }),
  ]);

  const excluded = new Set(optOuts.map((o) => o.user_id));
  return members.map((m) => m.user_id).filter((id) => !excluded.has(id));
}

/**
 * @param {object} event - Evento normalizado (loadEventForAlerts)
 * @param {object} [opts]
 * @param {string|null} [opts.excludeUserId] - Creador del evento
 * @returns {Promise<Map<string, {reason: string, detail: string}>>}
 */
export async function findRecipients(
  event,
  { excludeUserId = null, prismaClient = prisma } = {},
) {
  const orFilters = buildAlertOrFilters(event);

  const [alerts, employeeIds] = await Promise.all([
    orFilters.length > 0
      ? prismaClient.eventAlert.findMany({
          where: { active: true, OR: orFilters },
          select: {
            user_id: true,
            type: true,
            tag_id: true,
            organizer_id: true,
            center_lat: true,
            center_lng: true,
            radius_km: true,
            label: true,
          },
        })
      : Promise.resolve([]),
    event.enterpriseId
      ? findEnterpriseRecipients(event.enterpriseId, prismaClient)
      : Promise.resolve([]),
  ]);

  const recipients = new Map();

  for (const userId of employeeIds) {
    assignReason(recipients, userId, {
      reason: EVENT_ALERT_REASONS.ENTERPRISE,
      detail: event.organizerName ?? "",
    });
  }

  for (const alert of alerts) {
    const match = resolveAlertMatch(alert, event);
    if (match) assignReason(recipients, alert.user_id, match);
  }

  if (excludeUserId) recipients.delete(String(excludeUserId));
  return recipients;
}

// ---------------------------------------------------------------------------
// Construcción de mensajes
// ---------------------------------------------------------------------------

export function buildReasonText(reason, detail) {
  switch (reason) {
    case EVENT_ALERT_REASONS.ENTERPRISE:
      return "Tu empresa ha publicado un evento";
    case EVENT_ALERT_REASONS.ORGANIZER:
      return detail ? `Nuevo evento de ${detail}` : "Nuevo evento de un organizador que sigues";
    case EVENT_ALERT_REASONS.TAG:
      return detail ? `Nuevo evento de ${detail}` : "Nuevo evento que te interesa";
    case EVENT_ALERT_REASONS.ZONE:
      return detail ? `Nuevo evento cerca de ${detail}` : "Nuevo evento cerca de ti";
    default:
      return "Nuevo evento";
  }
}

/**
 * Agrupa destinatarios por (motivo, detalle) en orden determinista,
 * para que cada grupo reciba un texto distinto y las claves de
 * idempotencia sean estables ante reintentos.
 */
export function groupByReason(recipients) {
  const groups = new Map();
  for (const [userId, { reason, detail }] of recipients) {
    const key = `${reason}|${detail}`;
    if (!groups.has(key)) groups.set(key, { reason, detail, userIds: [] });
    groups.get(key).userIds.push(userId);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => ({ ...group, userIds: group.userIds.sort() }));
}

export function chunkUserIds(userIds, size = EVENT_ALERT_MAX_BATCH) {
  const step = Math.max(1, Math.floor(size));
  const chunks = [];
  for (let i = 0; i < userIds.length; i += step) {
    chunks.push(userIds.slice(i, i + step));
  }
  return chunks;
}

function formatDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  const fmt = (opts) =>
    new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", ...opts }).format(d);
  return {
    date: fmt({ day: "2-digit", month: "2-digit", year: "numeric" }),
    time: fmt({ hour: "2-digit", minute: "2-digit", hour12: false }),
  };
}

export function buildEventAlertMatchedData(event, group, groupIndex, chunk, chunkIndex) {
  const { date, time } = formatDate(event.startDate);
  return {
    idempotencyKey: `${EVENT_ALERT_MATCHED}:${event.id}:${group.reason}:${groupIndex}:chunk:${chunkIndex}`,
    eventId: event.id,
    eventKind: event.kind,
    eventName: event.name,
    date,
    time,
    city: event.city ?? "",
    organizerName: event.organizerName ?? "",
    reason: group.reason,
    reasonText: buildReasonText(group.reason, group.detail),
    channels: [...EVENT_ALERT_CHANNELS],
    priority: group.reason === EVENT_ALERT_REASONS.ENTERPRISE ? "high" : "normal",
    userIds: chunk,
  };
}

export function buildBatchFallbackPayload(data) {
  const { idempotencyKey, channels, priority, userIds, ...shared } = data;
  return {
    idempotencyKey,
    type: EVENT_ALERT_NOTIFICATION_TYPE,
    channels,
    priority,
    sharedData: shared,
    userIds,
  };
}

// ---------------------------------------------------------------------------
// Orquestación
// ---------------------------------------------------------------------------

/**
 * Ejecuta el matchmaking completo para un evento ya cargado.
 *
 * @param {object} event - Evento normalizado (loadEventForAlerts)
 * @param {object} [deps] - Dependencias inyectables para tests
 * @returns {Promise<{ matchedCount: number, chunksPublished: number, fallbacks: number, payloads: object[] }>}
 */
export async function processEventAlertMatches(event, deps = {}) {
  const {
    prismaClient = prisma,
    publish = (data) => rabbitmq.publish(EVENT_ALERT_MATCHED, data),
    sendBatchHttp = notificationsService.sendBatchNotification,
    maxBatchRecipients = EVENT_ALERT_MAX_BATCH,
    excludeUserId = null,
  } = deps;

  const recipients = await findRecipients(event, { excludeUserId, prismaClient });
  if (recipients.size === 0) {
    return { matchedCount: 0, chunksPublished: 0, fallbacks: 0, payloads: [] };
  }

  const payloads = [];
  let fallbacks = 0;
  let failures = 0;

  const groups = groupByReason(recipients);
  for (let g = 0; g < groups.length; g++) {
    const chunks = chunkUserIds(groups[g].userIds, maxBatchRecipients);
    for (let c = 0; c < chunks.length; c++) {
      const data = buildEventAlertMatchedData(event, groups[g], g + 1, chunks[c], c + 1);
      payloads.push(data);

      let published = false;
      try {
        published = (await publish(data)) !== false;
      } catch (error) {
        console.error(
          `[EventAlertsMatcher] Error publicando ${data.idempotencyKey}:`,
          error?.message ?? error,
        );
      }

      if (!published) {
        fallbacks += 1;
        const result =
          typeof sendBatchHttp === "function"
            ? await sendBatchHttp(buildBatchFallbackPayload(data)).catch(() => null)
            : null;
        if (!result) failures += 1;
      }
    }
  }

  return {
    matchedCount: recipients.size,
    chunksPublished: payloads.length,
    fallbacks,
    failures,
    payloads,
  };
}

export const EventAlertsMatcherService = {
  loadEventForAlerts,
  buildAlertOrFilters,
  resolveAlertMatch,
  findRecipients,
  buildReasonText,
  groupByReason,
  chunkUserIds,
  buildEventAlertMatchedData,
  buildBatchFallbackPayload,
  processEventAlertMatches,
};
