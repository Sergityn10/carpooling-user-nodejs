import crypto from "crypto";
import prisma from "../lib/prisma.js";
import {
  ensureShareFields,
  isPrivateServiceEvent,
} from "./eventVisibilityService.js";

/**
 * Widget embebible: la organización inserta en la web de su evento un bloque con los
 * viajes de YouConnext (/embed/e/:embed_token en la webapp).
 *
 * Reglas:
 * - Clave propia (embed_token), distinta de share_token y join_code: el HTML de la web
 *   del cliente nunca contiene el enlace privado ni el código.
 * - Solo funciona activado y en los dominios de la web del evento (embed_allowed_origins),
 *   que son obligatorios para activarlo. La webapp los usa como `frame-ancestors`.
 * - Vale para eventos públicos y privados.
 */

export const MAX_EMBED_ORIGINS = 5;
const EMBED_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,64}$/;
const HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** Token aleatorio apto para URL (24 caracteres). */
export function generateEmbedToken() {
  return crypto.randomBytes(18).toString("base64url");
}

export function isValidEmbedToken(token) {
  return EMBED_TOKEN_REGEX.test(String(token || ""));
}

/**
 * Convierte lo que escribe la organización ("miweb.com", "https://www.miweb.com/boda",
 * varias separadas por comas o saltos de línea) en orígenes normalizados.
 * Solo https (http únicamente para localhost, para pruebas). Sin comodines.
 * Devuelve { origins, invalid }.
 */
export function normalizeEmbedOrigins(input) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  const origins = [];
  const invalid = [];

  for (const entry of raw) {
    const value = String(entry ?? "").trim();
    if (!value) continue;

    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
      ? value
      : `https://${value}`;
    let url;
    try {
      url = new URL(withScheme);
    } catch {
      invalid.push(value);
      continue;
    }

    const host = url.hostname.toLowerCase();
    const isLocal = LOCAL_HOSTS.has(host);
    const validProtocol =
      url.protocol === "https:" || (isLocal && url.protocol === "http:");
    if (!validProtocol || (!isLocal && !HOSTNAME_REGEX.test(host)) || url.username || url.password) {
      invalid.push(value);
      continue;
    }

    const origin = `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
    if (!origins.includes(origin)) origins.push(origin);
  }

  return { origins, invalid };
}

export function parseStoredOrigins(stored) {
  return normalizeEmbedOrigins(stored).origins;
}

/**
 * Orígenes para `frame-ancestors`: cada dominio con y sin "www.", para que funcione
 * tanto en miweb.com como en www.miweb.com sin que la organización tenga que poner los dos.
 */
export function buildFrameAncestors(origins) {
  const result = [];
  const add = (o) => {
    if (!result.includes(o)) result.push(o);
  };
  for (const origin of origins ?? []) {
    add(origin);
    let url;
    try {
      url = new URL(origin);
    } catch {
      continue;
    }
    const host = url.hostname;
    if (LOCAL_HOSTS.has(host)) continue;
    const port = url.port ? `:${url.port}` : "";
    if (host.startsWith("www.")) {
      add(`${url.protocol}//${host.slice(4)}${port}`);
    } else if (host.split(".").length === 2) {
      add(`${url.protocol}//www.${host}${port}`);
    }
  }
  return result;
}

/** Garantiza que el evento tenga embed_token. Devuelve el evento actualizado. */
export async function ensureEmbedToken(serviceEvent, prismaClient = prisma) {
  if (!serviceEvent || serviceEvent.embed_token) return serviceEvent;
  return prismaClient.serviceEvent.update({
    where: { id: serviceEvent.id },
    data: { embed_token: generateEmbedToken() },
  });
}

/** Estado del widget que se devuelve SOLO a la organización dueña. */
export function buildEmbedInfo(serviceEvent, enterprise = null) {
  if (!serviceEvent) return null;
  const allowedOrigins = parseStoredOrigins(serviceEvent.embed_allowed_origins);
  const suggested = enterprise?.website
    ? normalizeEmbedOrigins(enterprise.website).origins[0] || null
    : null;
  return {
    enabled: Boolean(serviceEvent.embed_enabled),
    token: serviceEvent.embed_token || null,
    allowed_origins: allowedOrigins,
    suggested_origin: suggested,
    visibility: serviceEvent.visibility,
    // Funciona de verdad solo si está activado, tiene clave y al menos un dominio
    active: Boolean(
      serviceEvent.embed_enabled && serviceEvent.embed_token && allowedOrigins.length > 0,
    ),
  };
}

/**
 * Datos del evento para la página del widget. Solo los pide el servidor de la webapp
 * con la clave interna. Incluye la ruta de unión (con share_token) de los eventos privados
 * para que la webapp redirija en el servidor: nunca se escribe en el HTML del widget.
 */
export async function buildInternalEmbedPayload(serviceEvent, prismaClient = prisma) {
  const allowedOrigins = parseStoredOrigins(serviceEvent.embed_allowed_origins);
  const isPrivate = isPrivateServiceEvent(serviceEvent);

  let joinPath = null;
  if (isPrivate) {
    const withShare = serviceEvent.share_token
      ? serviceEvent
      : await ensureShareFields(serviceEvent, prismaClient);
    joinPath = withShare?.share_token ? `/e/${withShare.share_token}` : null;
  }

  return {
    event: {
      id: serviceEvent.id,
      title: serviceEvent.title,
      start_at: serviceEvent.start_at,
      end_at: serviceEvent.end_at,
      venue_name: serviceEvent.venue_name,
      address: serviceEvent.address_line1,
      city: serviceEvent.city,
      latitude: serviceEvent.latitude != null ? Number(serviceEvent.latitude) : null,
      longitude: serviceEvent.longitude != null ? Number(serviceEvent.longitude) : null,
      visibility: serviceEvent.visibility,
      status: serviceEvent.status,
      organizer: serviceEvent.enterprise?.name || null,
    },
    allowed_origins: allowedOrigins,
    frame_ancestors: buildFrameAncestors(allowedOrigins),
    links: {
      event_path: `/events/${serviceEvent.id}`,
      join_path: joinPath,
    },
  };
}
