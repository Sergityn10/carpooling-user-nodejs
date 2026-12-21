import crypto from "crypto";
import prisma from "../lib/prisma.js";

/**
 * Visibilidad de eventos de organización (service_events).
 *
 * - PUBLIC: aparece en listados, cercanos, descubrir y tendencias. Se comparte con /e/:slug.
 * - PRIVATE: oculto en toda la plataforma. Solo se accede con el enlace privado /e/:share_token.
 *   Quien abre el enlace e inicia sesión queda unido como participante y, a partir de ahí,
 *   puede ver el evento y sus viajes. La organización dueña puede regenerar el token.
 */

export const EVENT_VISIBILITY = Object.freeze({
  PUBLIC: "PUBLIC",
  PRIVATE: "PRIVATE",
});

/** Filtro Prisma para listados públicos de service_events. */
export const PUBLIC_SERVICE_EVENT_WHERE = Object.freeze({
  visibility: EVENT_VISIBILITY.PUBLIC,
});

/** Condición SQL equivalente para consultas en crudo (alias de tabla configurable). */
export function publicServiceEventSql(alias = "se") {
  return `${alias}.visibility = '${EVENT_VISIBILITY.PUBLIC}'`;
}

export function isPrivateServiceEvent(serviceEvent) {
  return serviceEvent?.visibility === EVENT_VISIBILITY.PRIVATE;
}

const JOIN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const JOIN_CODE_LENGTH = 8;

/**
 * Código corto tecleable para unirse a un evento (sin caracteres ambiguos: 0/O, 1/I/L).
 * Se guarda sin guion; se muestra como XXXX-XXXX.
 */
export function generateJoinCode() {
  let code = "";
  for (let i = 0; i < JOIN_CODE_LENGTH; i += 1) {
    code += JOIN_CODE_ALPHABET[crypto.randomInt(JOIN_CODE_ALPHABET.length)];
  }
  return code;
}

/** Normaliza lo que teclea el usuario: mayúsculas, sin espacios ni guiones. */
export function normalizeJoinCode(input) {
  return String(input || "")
    .toUpperCase()
    .replace(/[\s-]+/g, "");
}

export function formatJoinCode(code) {
  if (!code) return null;
  const clean = normalizeJoinCode(code);
  return clean.length === JOIN_CODE_LENGTH
    ? `${clean.slice(0, 4)}-${clean.slice(4)}`
    : clean;
}

function looksLikeJoinCode(normalized) {
  return (
    normalized.length === JOIN_CODE_LENGTH &&
    [...normalized].every((c) => JOIN_CODE_ALPHABET.includes(c))
  );
}

/** Genera un join_code que no esté en uso. */
export async function generateUniqueJoinCode(prismaClient = prisma) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateJoinCode();
    const existing = await prismaClient.serviceEvent.findUnique({
      where: { join_code: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }
  throw new Error("No se pudo generar un código de evento único");
}

/** Token aleatorio, no adivinable y apto para URL (32 caracteres). */
export function generateShareToken() {
  return crypto.randomBytes(24).toString("base64url");
}

export function slugify(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/g, "");
}

/**
 * Genera un slug único a partir del título (y año del evento si existe).
 * Si ya está en uso añade un sufijo aleatorio corto.
 */
export async function generateUniqueSlug(title, startAt, prismaClient = prisma) {
  const year = startAt ? new Date(startAt).getUTCFullYear() : null;
  let base = slugify(title) || "evento";
  if (year && !base.endsWith(String(year))) base = `${base}-${year}`;

  let candidate = base;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await prismaClient.serviceEvent.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
    candidate = `${base}-${crypto.randomBytes(3).toString("hex")}`;
  }
  return `${base}-${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * Garantiza que el evento tenga slug y share_token (los eventos anteriores a esta
 * funcionalidad no los tienen). Devuelve el evento actualizado.
 */
export async function ensureShareFields(serviceEvent, prismaClient = prisma) {
  if (!serviceEvent) return serviceEvent;
  const data = {};
  if (!serviceEvent.slug) {
    data.slug = await generateUniqueSlug(
      serviceEvent.title,
      serviceEvent.start_at,
      prismaClient,
    );
  }
  if (!serviceEvent.share_token) data.share_token = generateShareToken();
  if (!serviceEvent.join_code) {
    data.join_code = await generateUniqueJoinCode(prismaClient);
  }
  if (Object.keys(data).length === 0) return serviceEvent;

  return prismaClient.serviceEvent.update({
    where: { id: serviceEvent.id },
    data,
  });
}

/**
 * Datos del enlace para compartir que se devuelven SOLO a la organización dueña.
 * Para eventos públicos se comparte el slug; para privados, el token.
 */
export function buildShareInfo(serviceEvent) {
  if (!serviceEvent) return null;
  const isPrivate = isPrivateServiceEvent(serviceEvent);
  const key = isPrivate ? serviceEvent.share_token : serviceEvent.slug;
  return {
    visibility: serviceEvent.visibility || EVENT_VISIBILITY.PUBLIC,
    slug: serviceEvent.slug || null,
    share_token: serviceEvent.share_token || null,
    join_code: formatJoinCode(serviceEvent.join_code),
    share_path: key ? `/e/${key}` : null,
  };
}

/**
 * ¿Puede el solicitante ver un service_event?
 * Públicos: siempre. Privados: admin, organización dueña (o miembro suyo) o participante.
 */
export async function canAccessServiceEvent(
  serviceEvent,
  { user = null, enterprise = null, isAdmin = false } = {},
  prismaClient = prisma,
) {
  if (!serviceEvent) return false;
  if (!isPrivateServiceEvent(serviceEvent)) return true;
  if (isAdmin || user?.role?.name === "admin") return true;
  if (enterprise && String(enterprise.id) === String(serviceEvent.enterprise_id)) {
    return true;
  }
  if (user?.id) {
    const participant = await prismaClient.serviceEventParticipant.findUnique({
      where: {
        user_id_service_event_id: {
          user_id: user.id,
          service_event_id: serviceEvent.id,
        },
      },
      select: { user_id: true },
    });
    if (participant) return true;
  }
  return false;
}

/**
 * Resuelve un service_event a partir de la clave de un enlace /e/:key.
 * - share_token: válido para eventos públicos y privados.
 * - join_code (con o sin guion, en cualquier caja): mismo acceso que share_token.
 * - slug: solo para eventos públicos (un slug no da acceso a un evento privado).
 * Devuelve { serviceEvent, viaToken } o null.
 */
export async function findServiceEventByLinkKey(key, include, prismaClient = prisma) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey || cleanKey.length > 160) return null;

  const byToken = await prismaClient.serviceEvent.findUnique({
    where: { share_token: cleanKey },
    ...(include ? { include } : {}),
  });
  if (byToken) return { serviceEvent: byToken, viaToken: true };

  const normalizedCode = normalizeJoinCode(cleanKey);
  if (looksLikeJoinCode(normalizedCode)) {
    const byCode = await prismaClient.serviceEvent.findUnique({
      where: { join_code: normalizedCode },
      ...(include ? { include } : {}),
    });
    if (byCode) return { serviceEvent: byCode, viaToken: true };
  }

  const bySlug = await prismaClient.serviceEvent.findUnique({
    where: { slug: cleanKey },
    ...(include ? { include } : {}),
  });
  if (bySlug && !isPrivateServiceEvent(bySlug)) {
    return { serviceEvent: bySlug, viaToken: false };
  }
  return null;
}
