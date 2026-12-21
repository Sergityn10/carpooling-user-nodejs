import prisma from "../lib/prisma.js";
import cacheService from "./cacheService.js";
import { GeoPoint } from "../utils/geoPoint.js";
import {
  mapServiceEventToStandardEvent,
  normalizePlatformEvent,
} from "../adapters/serviceEventAdapter.js";

/**
 * Servicio de descubrimiento de eventos ("Descubrir").
 *
 * Combina señales sencillas y explicables para recomendar eventos a
 * asistentes y empleados: su empresa, sus intereses, compañeros apuntados,
 * cercanía, popularidad y proximidad en el tiempo. Cada resultado incluye
 * `reasons` para que el frontend explique por qué se recomienda.
 */

export const DISCOVERY_WEIGHTS = Object.freeze({
  MY_ENTERPRISE: 50,
  PER_INTEREST_TAG: 15,
  PER_COWORKER: 5,
  MAX_COWORKERS: 25,
  MAX_PROXIMITY: 20,
  MAX_POPULARITY: 10,
  SOON: 10,
});

export const DEFAULT_RADIUS_KM = 50;
const SOON_WINDOW_DAYS = 14;
const CANDIDATE_LIMIT = 200;
const FEED_CACHE_TTL_SECONDS = 300;
const TRENDING_WINDOW_DAYS = 30;
const SERVICE_EVENT_VISIBLE_STATUSES = ["approved", "requested"];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Calcula la puntuación de un evento normalizado para un usuario.
 * Función pura (sin E/S) para que sea fácil de testear.
 *
 * @param {Object} event - Evento normalizado (normalizePlatformEvent / mapServiceEventToStandardEvent)
 *   con `participants_count`.
 * @param {Object} ctx
 * @param {Set<string>} ctx.enterpriseIds - Empresas de las que el usuario es miembro activo
 * @param {Set<number>} ctx.interestTagIds - Tags de interés del usuario
 * @param {Set<string>} ctx.interestTagNames - Nombres (minúsculas) de tags de interés
 * @param {Map<string, number>} ctx.coworkersByEvent - eventId -> nº de compañeros apuntados
 * @param {GeoPoint|null} ctx.origin - Ubicación del usuario (opcional)
 * @param {number} ctx.radiusKm - Radio de cercanía
 * @param {Date} ctx.now
 * @returns {{ score: number, reasons: string[], distance_km: number|null }}
 */
export function scoreEvent(event, ctx) {
  const W = DISCOVERY_WEIGHTS;
  let score = 0;
  const reasons = [];

  const enterpriseId = event.enterprise_id ?? null;
  if (enterpriseId && ctx.enterpriseIds.has(enterpriseId)) {
    score += W.MY_ENTERPRISE;
    reasons.push("Tu empresa");
  }

  const matchedTags = (event.tags ?? [])
    .map((et) => et?.tag ?? et)
    .filter(
      (tag) =>
        tag &&
        ((tag.id && ctx.interestTagIds.has(tag.id)) ||
          (tag.name && ctx.interestTagNames.has(String(tag.name).toLowerCase()))),
    );
  if (matchedTags.length > 0) {
    score += W.PER_INTEREST_TAG * matchedTags.length;
    reasons.push(`Te interesa: ${matchedTags.map((t) => t.name).join(", ")}`);
  }

  const coworkers = ctx.coworkersByEvent.get(event.id) ?? 0;
  if (coworkers > 0) {
    score += Math.min(W.MAX_COWORKERS, W.PER_COWORKER * coworkers);
    reasons.push(
      coworkers === 1 ? "1 compañero va" : `${coworkers} compañeros van`,
    );
  }

  let distanceKm = null;
  if (ctx.origin && event.latitude != null && event.longitude != null) {
    distanceKm = ctx.origin.distanceTo({
      lat: event.latitude,
      lng: event.longitude,
    });
    if (distanceKm <= ctx.radiusKm) {
      score += W.MAX_PROXIMITY * (1 - distanceKm / ctx.radiusKm);
      reasons.push("Cerca de ti");
    }
  }

  const participants = event.participants_count ?? 0;
  if (participants > 0) {
    score += Math.min(
      W.MAX_POPULARITY,
      Math.round(Math.log2(1 + participants) * 2),
    );
    if (participants >= 10) reasons.push("Popular");
  }

  const startMs = new Date(event.start_date).getTime();
  const nowMs = ctx.now.getTime();
  if (
    Number.isFinite(startMs) &&
    startMs >= nowMs &&
    startMs - nowMs <= SOON_WINDOW_DAYS * DAY_MS
  ) {
    score += W.SOON;
    reasons.push("Próximamente");
  }

  return {
    score: Math.round(score * 10) / 10,
    reasons,
    distance_km: distanceKm != null ? Math.round(distanceKm * 10) / 10 : null,
  };
}

/**
 * Ordena eventos puntuados: mayor puntuación primero; a igualdad, el más próximo en el tiempo.
 */
export function compareScored(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  return new Date(a.start_date).getTime() - new Date(b.start_date).getTime();
}

// ---------------------------------------------------------------------------
// Caché por usuario (con invalidación explícita al cambiar intereses o unirse)
// ---------------------------------------------------------------------------

const userCacheKeys = new Map(); // userId -> Set<cacheKey>

function feedCacheKey(userId, origin, radiusKm) {
  const loc = origin
    ? `${origin.lat.toFixed(2)},${origin.lng.toFixed(2)}`
    : "none";
  return `discover:${userId}:${loc}:${radiusKm}`;
}

export async function invalidateUserFeed(userId) {
  const keys = userCacheKeys.get(String(userId));
  if (!keys) return;
  await Promise.all([...keys].map((k) => cacheService.del(k)));
  userCacheKeys.delete(String(userId));
}

// ---------------------------------------------------------------------------
// Acceso a datos
// ---------------------------------------------------------------------------

function upcomingServiceEventWhere(now) {
  return {
    OR: [{ end_at: { gte: now } }, { end_at: null, start_at: { gte: now } }],
    status: { in: SERVICE_EVENT_VISIBLE_STATUSES },
    // Los eventos privados nunca se recomiendan ni aparecen en tendencias
    visibility: "PUBLIC",
  };
}

const ORG_SELECT = { select: { id: true, name: true, logo: true, website: true } };

/**
 * Contexto neutro para visitantes anónimos (modo invitado): sin intereses,
 * empresa ni historial, así que el ranking solo usa señales públicas
 * (proximidad, fecha y popularidad).
 */
function anonymousUserContext() {
  return {
    interestTagIds: new Set(),
    interestTagNames: new Set(),
    enterpriseIds: new Set(),
    coworkerIds: [],
    joinedIds: new Set(),
    prefRadiusKm: null,
  };
}

async function loadUserContext(userId) {
  if (!userId) return anonymousUserContext();

  const [interests, memberships, joinedPlatform, joinedService, radiusPref] =
    await Promise.all([
      prisma.userInterest.findMany({
        where: { user_id: userId },
        select: { tag: { select: { id: true, name: true } } },
      }),
      prisma.enterpriseMember.findMany({
        where: { user_id: userId, status: "ACTIVE" },
        select: { enterprise_id: true },
      }),
      prisma.eventParticipant.findMany({
        where: { user_id: userId },
        select: { event_id: true },
      }),
      prisma.serviceEventParticipant.findMany({
        where: { user_id: userId },
        select: { service_event_id: true },
      }),
      prisma.userPreference.findUnique({
        where: {
          user_id_pref_key: { user_id: userId, pref_key: "discovery_radius_km" },
        },
        select: { value: true },
      }),
    ]);

  const enterpriseIds = new Set(memberships.map((m) => m.enterprise_id));

  const coworkerIds =
    enterpriseIds.size > 0
      ? (
          await prisma.enterpriseMember.findMany({
            where: {
              enterprise_id: { in: [...enterpriseIds] },
              status: "ACTIVE",
              user_id: { not: userId },
            },
            select: { user_id: true },
            distinct: ["user_id"],
          })
        ).map((m) => m.user_id)
      : [];

  const prefRadius = parseFloat(radiusPref?.value);

  return {
    interestTagIds: new Set(interests.map((i) => i.tag.id)),
    interestTagNames: new Set(interests.map((i) => i.tag.name.toLowerCase())),
    enterpriseIds,
    coworkerIds,
    joinedIds: new Set([
      ...joinedPlatform.map((p) => p.event_id),
      ...joinedService.map((p) => p.service_event_id),
    ]),
    prefRadiusKm:
      Number.isFinite(prefRadius) && prefRadius > 0 ? prefRadius : null,
  };
}

async function loadCandidates(now, excludeIds) {
  const exclude = [...excludeIds];

  const [platformEvents, serviceEvents] = await Promise.all([
    prisma.platformEvent.findMany({
      where: {
        end_date: { gte: now },
        ...(exclude.length ? { id: { notIn: exclude } } : {}),
      },
      include: {
        company: ORG_SELECT,
        enterprise: ORG_SELECT,
        tags: { include: { tag: true } },
        _count: { select: { participants: true } },
      },
      orderBy: { start_date: "asc" },
      take: CANDIDATE_LIMIT,
    }),
    prisma.serviceEvent.findMany({
      where: {
        ...upcomingServiceEventWhere(now),
        ...(exclude.length ? { id: { notIn: exclude } } : {}),
      },
      omit: { image: true },
      include: {
        enterprise: ORG_SELECT,
        _count: { select: { participants: true } },
      },
      orderBy: { start_at: "asc" },
      take: CANDIDATE_LIMIT,
    }),
  ]);

  return [
    ...platformEvents.map(({ _count, ...pe }) => ({
      ...normalizePlatformEvent(pe),
      participants_count: _count.participants,
    })),
    ...serviceEvents.map(({ _count, ...se }) => ({
      ...mapServiceEventToStandardEvent(se),
      participants_count: _count.participants,
    })),
  ];
}

async function countCoworkersByEvent(coworkerIds, eventIds) {
  const result = new Map();
  if (coworkerIds.length === 0 || eventIds.length === 0) return result;

  const [platform, service] = await Promise.all([
    prisma.eventParticipant.groupBy({
      by: ["event_id"],
      where: { user_id: { in: coworkerIds }, event_id: { in: eventIds } },
      _count: { _all: true },
    }),
    prisma.serviceEventParticipant.groupBy({
      by: ["service_event_id"],
      where: {
        user_id: { in: coworkerIds },
        service_event_id: { in: eventIds },
      },
      _count: { _all: true },
    }),
  ]);

  for (const row of platform) result.set(row.event_id, row._count._all);
  for (const row of service)
    result.set(row.service_event_id, row._count._all);
  return result;
}

/**
 * Feed personalizado "Para ti".
 *
 * @param {string|null} userId - null para visitantes anónimos (feed genérico)
 * @param {Object} opts
 * @param {number} [opts.lat]
 * @param {number} [opts.lng]
 * @param {number} [opts.radiusKm]
 * @param {"all"|"enterprise"} [opts.scope] - "enterprise" limita a eventos de las empresas del usuario
 * @param {number} [opts.page]
 * @param {number} [opts.limit]
 */
export async function getDiscoverFeed(
  userId,
  { lat, lng, radiusKm, scope = "all", page = 1, limit = 20 } = {},
) {
  const now = new Date();
  const userCtx = await loadUserContext(userId);

  const origin =
    lat != null && lng != null
      ? new GeoPoint(Number(lat).toFixed(2), Number(lng).toFixed(2))
      : null;
  const effectiveRadius = radiusKm ?? userCtx.prefRadiusKm ?? DEFAULT_RADIUS_KM;

  // Todos los anónimos comparten la misma entrada de caché por ubicación
  // (redondeada a ~1 km), lo que amortigua el tráfico de invitados.
  const cacheKey = feedCacheKey(userId ?? "anon", origin, effectiveRadius);
  let scored = null;
  const cached = await cacheService.get(cacheKey);
  if (cached) {
    try {
      scored = JSON.parse(cached);
    } catch {
      scored = null;
    }
  }

  if (!scored) {
    const candidates = await loadCandidates(now, userCtx.joinedIds);
    const coworkersByEvent = await countCoworkersByEvent(
      userCtx.coworkerIds,
      candidates.map((e) => e.id),
    );

    const ctx = {
      ...userCtx,
      coworkersByEvent,
      origin,
      radiusKm: effectiveRadius,
      now,
    };

    scored = candidates
      .map((event) => {
        const { score, reasons, distance_km } = scoreEvent(event, ctx);
        return {
          ...event,
          ...(distance_km != null ? { distance_km } : {}),
          score,
          reasons,
          is_my_enterprise: Boolean(
            event.enterprise_id && userCtx.enterpriseIds.has(event.enterprise_id),
          ),
          coworkers_going: coworkersByEvent.get(event.id) ?? 0,
        };
      })
      .sort(compareScored);

    await cacheService.set(
      cacheKey,
      JSON.stringify(scored),
      "EX",
      FEED_CACHE_TTL_SECONDS,
    );
    if (userId) {
      const keys = userCacheKeys.get(String(userId)) ?? new Set();
      keys.add(cacheKey);
      userCacheKeys.set(String(userId), keys);
    }
  }

  const filtered =
    scope === "enterprise" ? scored.filter((e) => e.is_my_enterprise) : scored;

  const pageNum = Math.max(1, page);
  const skip = (pageNum - 1) * limit;
  const total = filtered.length;

  return {
    events: filtered.slice(skip, skip + limit),
    pagination: {
      page: pageNum,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      radius_km: effectiveRadius,
    },
  };
}

/**
 * Eventos con más participantes en los próximos días (público).
 */
export async function getTrendingEvents({ limit = 10 } = {}) {
  const cacheKey = `discover:trending:${limit}`;
  const cached = await cacheService.get(cacheKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {
      // recalcular
    }
  }

  const now = new Date();
  const until = new Date(now.getTime() + TRENDING_WINDOW_DAYS * DAY_MS);

  const [platformEvents, serviceEvents] = await Promise.all([
    prisma.platformEvent.findMany({
      where: { end_date: { gte: now }, start_date: { lte: until } },
      include: {
        company: ORG_SELECT,
        enterprise: ORG_SELECT,
        tags: { include: { tag: true } },
        _count: { select: { participants: true } },
      },
      orderBy: [{ participants: { _count: "desc" } }, { start_date: "asc" }],
      take: limit,
    }),
    prisma.serviceEvent.findMany({
      where: {
        ...upcomingServiceEventWhere(now),
        start_at: { lte: until },
      },
      omit: { image: true },
      include: {
        enterprise: ORG_SELECT,
        _count: { select: { participants: true } },
      },
      orderBy: [{ participants: { _count: "desc" } }, { start_at: "asc" }],
      take: limit,
    }),
  ]);

  const events = [
    ...platformEvents.map(({ _count, ...pe }) => ({
      ...normalizePlatformEvent(pe),
      participants_count: _count.participants,
    })),
    ...serviceEvents.map(({ _count, ...se }) => ({
      ...mapServiceEventToStandardEvent(se),
      participants_count: _count.participants,
    })),
  ]
    .sort(
      (a, b) =>
        b.participants_count - a.participants_count ||
        new Date(a.start_date) - new Date(b.start_date),
    )
    .slice(0, limit);

  await cacheService.set(cacheKey, JSON.stringify(events), "EX", 120);
  return events;
}

// ---------------------------------------------------------------------------
// Intereses del usuario
// ---------------------------------------------------------------------------

export async function getUserInterests(userId) {
  const rows = await prisma.userInterest.findMany({
    where: { user_id: userId },
    select: { tag: { select: { id: true, name: true, description: true } } },
    orderBy: { created_at: "asc" },
  });
  return rows.map((r) => r.tag);
}

/**
 * Reemplaza los intereses del usuario. Devuelve null si algún tag no existe.
 */
export async function setUserInterests(userId, tagIds) {
  const uniqueIds = [...new Set(tagIds)];

  if (uniqueIds.length > 0) {
    const existing = await prisma.tag.count({
      where: { id: { in: uniqueIds } },
    });
    if (existing !== uniqueIds.length) return null;
  }

  await prisma.$transaction([
    prisma.userInterest.deleteMany({ where: { user_id: userId } }),
    ...(uniqueIds.length
      ? [
          prisma.userInterest.createMany({
            data: uniqueIds.map((tag_id) => ({ user_id: userId, tag_id })),
          }),
        ]
      : []),
  ]);

  await invalidateUserFeed(userId);
  return getUserInterests(userId);
}
