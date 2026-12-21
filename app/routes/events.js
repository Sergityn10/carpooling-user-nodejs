import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import { enterpriseAuthorization } from "../middlewares/enterpriseAuthorization.js";
import { methods as events } from "../controllers/events.js";
import { discovery } from "../controllers/discovery.js";
import { eventPredictions } from "../controllers/eventPredictions.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { publicRead } from "../middlewares/publicAccess.js";
import {
  discoverQuerySchema,
  trendingQuerySchema,
} from "../schemas/discovery.js";

const router = Router();

// Lectura pública (modo invitado): `publicRead` resuelve la sesión si existe y
// limita por IP las peticiones anónimas. Ver middlewares/publicAccess.js.

// Rutas estáticas antes de rutas parametrizadas (:id)
router.get("/", publicRead, events.getAllEvents);
router.get("/nearby", publicRead, events.getNearbyEvents);
router.get(
  "/discover",
  publicRead,
  validateRequest(discoverQuerySchema, "query"),
  discovery.discoverEvents,
);
router.get(
  "/trending",
  publicRead,
  validateRequest(trendingQuerySchema, "query"),
  discovery.trendingEvents,
);
router.get("/me/joined", authorization.isLoged, events.getMyJoinedEvents);
router.get("/code/:code", authorization.isLoged, events.getEventByCode);
// Enlaces para compartir: /e/:key en la webapp (slug público o token privado)
router.get("/link/:key", publicRead, events.getEventByLink);
router.post("/link/:key/join", authorization.isLoged, events.joinEventByLink);
router.post("/", enterpriseAuthorization.isEnterpriseOrAdmin, events.createEvent);

router.get("/:id", publicRead, events.getEventById);
router.get("/:id/details", publicRead, events.getEventById);
// Previsión de participantes: autenticación y propiedad se validan en el controlador
// (admin, cuenta de la empresa organizadora o miembro ADMIN/MANAGER)
router.get("/:id/prediction", eventPredictions.getEventPrediction);
router.patch(
  "/:id",
  enterpriseAuthorization.isEnterpriseOrAdmin,
  events.updateEvent,
);
router.delete(
  "/:id",
  enterpriseAuthorization.isEnterpriseOrAdmin,
  events.deleteEvent,
);
router.post("/:id/join", authorization.isLoged, events.joinEvent);
router.delete("/:id/join", authorization.isLoged, events.leaveEvent);
router.get("/:id/participants", publicRead, events.getEventParticipants);
router.get(
  "/:id/participants/details",
  authorization.isLoged,
  events.getEventParticipantsDetailed,
);

export default router;
