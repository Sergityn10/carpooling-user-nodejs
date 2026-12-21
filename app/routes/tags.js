import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import { methods as events } from "../controllers/events.js";
import { publicRead } from "../middlewares/publicAccess.js";

const router = Router();

// Público (modo invitado): necesario para los filtros de eventos.
router.get("/", publicRead, events.getAllTags);
router.post("/", authorization.onlyAdmin, events.createTag);
router.delete("/:id", authorization.onlyAdmin, events.deleteTag);

export default router;
