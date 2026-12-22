import prisma from "../lib/prisma.js";
import {
  buildInternalEmbedPayload,
  isValidEmbedToken,
  parseStoredOrigins,
} from "../services/eventEmbedService.js";

/**
 * GET /internal/embed/:token — datos del evento para la página del widget.
 * Solo lo llama el servidor de la webapp (clave interna). Responde 404 igual si la
 * clave no existe, si el widget está desactivado o si no tiene dominios: no se
 * distingue un caso de otro.
 */
async function getEmbedEvent(req, res) {
  const token = String(req.params.token || "");
  if (!isValidEmbedToken(token)) {
    return res.status(404).send({ status: "Error", message: "Not found" });
  }

  try {
    const row = await prisma.serviceEvent.findUnique({
      where: { embed_token: token },
      include: { enterprise: { select: { name: true } } },
    });
    if (
      !row ||
      !row.embed_enabled ||
      parseStoredOrigins(row.embed_allowed_origins).length === 0
    ) {
      return res.status(404).send({ status: "Error", message: "Not found" });
    }

    const payload = await buildInternalEmbedPayload(row);
    return res.status(200).send({ status: "Success", ...payload });
  } catch (error) {
    console.error("Error obteniendo evento del widget", error?.message ?? error);
    return res.status(500).send({ status: "Error", message: "Embed lookup failed" });
  }
}

export const methods = { getEmbedEvent };
