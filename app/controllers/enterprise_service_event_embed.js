import prisma from "../lib/prisma.js";
import {
  MAX_EMBED_ORIGINS,
  buildEmbedInfo,
  ensureEmbedToken,
  generateEmbedToken,
  normalizeEmbedOrigins,
  parseStoredOrigins,
} from "../services/eventEmbedService.js";

/**
 * Widget para la web del evento, desde el panel de organización.
 * GET   /api/enterprise/service-events/:id/embed             → estado (crea la clave si falta)
 * PATCH /api/enterprise/service-events/:id/embed             → { enabled?, allowed_origins? }
 * POST  /api/enterprise/service-events/:id/embed/regenerate  → nueva clave (el snippet anterior deja de funcionar)
 */

function readId(req) {
  return req.params.id ? String(req.params.id).trim() : "";
}

async function findOwnedEvent(req) {
  const id = readId(req);
  if (!id) return null;
  return prisma.serviceEvent.findFirst({
    where: { id, enterprise_id: req.enterprise.id },
  });
}

async function loadEnterpriseWebsite(enterpriseId) {
  const row = await prisma.enterprise.findUnique({
    where: { id: enterpriseId },
    select: { website: true },
  });
  return row || null;
}

async function respondWithInfo(res, req, row, extra = {}) {
  const enterprise = await loadEnterpriseWebsite(req.enterprise.id);
  return res
    .status(200)
    .send({ status: "Success", ...extra, embed: buildEmbedInfo(row, enterprise) });
}

async function getEmbed(req, res) {
  try {
    const row = await findOwnedEvent(req);
    if (!row) {
      return res.status(404).send({ status: "Error", message: "Service event not found" });
    }
    const withToken = await ensureEmbedToken(row);
    return respondWithInfo(res, req, withToken);
  } catch (error) {
    console.error("Error obteniendo widget del evento", error?.message ?? error);
    return res.status(500).send({ status: "Error", message: "Failed to get embed settings" });
  }
}

async function updateEmbed(req, res) {
  const body = req.body || {};
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return res.status(400).send({ status: "Error", message: "enabled debe ser true o false" });
  }

  try {
    const row = await findOwnedEvent(req);
    if (!row) {
      return res.status(404).send({ status: "Error", message: "Service event not found" });
    }

    const data = {};
    let origins = parseStoredOrigins(row.embed_allowed_origins);

    if (body.allowed_origins !== undefined) {
      const { origins: parsed, invalid } = normalizeEmbedOrigins(body.allowed_origins);
      if (invalid.length > 0) {
        return res.status(400).send({
          status: "Error",
          code: "EMBED_INVALID_ORIGIN",
          message: `Dirección web no válida: ${invalid.join(", ")}. Escribe solo el dominio (por ejemplo, miboda.com); debe usar https.`,
        });
      }
      if (parsed.length > MAX_EMBED_ORIGINS) {
        return res.status(400).send({
          status: "Error",
          code: "EMBED_TOO_MANY_ORIGINS",
          message: `Puedes indicar como máximo ${MAX_EMBED_ORIGINS} direcciones web.`,
        });
      }
      origins = parsed;
      data.embed_allowed_origins = parsed.length ? parsed.join(",") : null;
    }

    const willBeEnabled = body.enabled ?? row.embed_enabled;
    if (willBeEnabled && origins.length === 0) {
      return res.status(400).send({
        status: "Error",
        code: "EMBED_ORIGIN_REQUIRED",
        message: "Indica la dirección de la web del evento para activar el widget.",
      });
    }
    if (body.enabled !== undefined) data.embed_enabled = body.enabled;
    if (!row.embed_token) data.embed_token = generateEmbedToken();

    const updated = Object.keys(data).length
      ? await prisma.serviceEvent.update({ where: { id: row.id }, data })
      : row;
    return respondWithInfo(res, req, updated);
  } catch (error) {
    console.error("Error guardando widget del evento", error?.message ?? error);
    return res.status(500).send({ status: "Error", message: "Failed to update embed settings" });
  }
}

async function regenerateEmbed(req, res) {
  try {
    const row = await findOwnedEvent(req);
    if (!row) {
      return res.status(404).send({ status: "Error", message: "Service event not found" });
    }
    const updated = await prisma.serviceEvent.update({
      where: { id: row.id },
      data: { embed_token: generateEmbedToken() },
    });
    return respondWithInfo(res, req, updated, {
      message:
        "Clave del widget regenerada. Sustituye el código en tu web: el anterior ya no funciona.",
    });
  } catch (error) {
    console.error("Error regenerando widget del evento", error?.message ?? error);
    return res.status(500).send({ status: "Error", message: "Failed to regenerate embed key" });
  }
}

export const methods = { getEmbed, updateEmbed, regenerateEmbed };
