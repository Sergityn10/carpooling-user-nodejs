import { Router } from "express";
import { requireInternalService } from "../middlewares/internalServiceAuth.js";
import { methods as internalEmbed } from "../controllers/internal_embed.js";

/**
 * Rutas solo para otros servicios (clave interna). Se montan en /internal, fuera de
 * /api, para que no les afecte el rate limit por IP: todas las peticiones del widget
 * llegan desde la misma IP (el servidor de la webapp).
 */
const router = Router();

router.use(requireInternalService);
router.get("/embed/:token", internalEmbed.getEmbedEvent);

export default router;
