import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import {
  validateRequest,
  uuidParamSchema,
} from "../middlewares/validateRequest.js";
import { eventAlerts } from "../controllers/eventAlerts.js";
import {
  createEventAlertSchema,
  setEventAlertActiveSchema,
} from "../schemas/eventAlerts.js";

const router = Router();

router.use(authorization.isLoged);

router.get("/", eventAlerts.listMyAlerts);
router.post(
  "/",
  validateRequest(createEventAlertSchema),
  eventAlerts.createAlert,
);
router.patch(
  "/:id/active",
  validateRequest(uuidParamSchema, "params"),
  validateRequest(setEventAlertActiveSchema),
  eventAlerts.setAlertActive,
);
router.delete(
  "/:id",
  validateRequest(uuidParamSchema, "params"),
  eventAlerts.deleteAlert,
);

export default router;
