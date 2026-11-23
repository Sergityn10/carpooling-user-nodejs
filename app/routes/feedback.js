import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import { feedbackLimiter } from "../middlewares/rateLimiter.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import {
  createFeedbackSchema,
  updateFeedbackStatusSchema,
  confirmResolutionSchema,
  rejectResolutionSchema,
  feedbackFilterQuerySchema,
} from "../schemas/feedback.js";
import { methods as feedbackController } from "../controllers/feedback.js";

const router = Router();

// 1. Metadatos de la sección (Título, explicación y catálogo de categorías para la UI)
router.get("/categories", feedbackController.getMetadata);

// 2. Consulta de feedbacks propios (Usuarios particulares y Organizaciones para seguimiento)
// IMPORTANTE: Ruta estática antes de rutas parametrizadas /:id
router.get("/mine", authorization.isLoged, feedbackController.getMyFeedbacks);

// 3. CREACIÓN: Usuarios particulares y Organizaciones (Autenticados con isLoged + Rate Limiting + Validación y Sanitización)
router.post(
  "/",
  authorization.isLoged,
  feedbackLimiter,
  validateRequest(createFeedbackSchema),
  feedbackController.createFeedback
);

// 4. LECTURA GLOBAL: EXCLUSIVA PARA ADMINISTRADORES (onlyAdmin)
router.get(
  "/",
  authorization.onlyAdmin,
  validateRequest(feedbackFilterQuerySchema, "query"),
  feedbackController.listAllFeedback
);

// 5. ACCIONES DE VERIFICACIÓN POR EL USUARIO AUTOR
// Confirmar que el cambio ha resuelto el problema (pasa a 'resolved')
router.post(
  "/:id/confirm-resolution",
  authorization.isLoged,
  validateRequest(confirmResolutionSchema),
  feedbackController.confirmResolution
);

// Indicar que el cambio aún no resuelve el problema (vuelve a 'in_progress')
router.post(
  "/:id/reject-resolution",
  authorization.isLoged,
  validateRequest(rejectResolutionSchema),
  feedbackController.rejectResolution
);

// 6. DETALLE Y GESTIÓN: EXCLUSIVA PARA ADMINISTRADORES (onlyAdmin)
router.get("/:id", authorization.onlyAdmin, feedbackController.getFeedbackById);

router.patch(
  "/:id/status",
  authorization.onlyAdmin,
  validateRequest(updateFeedbackStatusSchema),
  feedbackController.updateFeedbackStatus
);

router.delete(
  "/:id",
  authorization.onlyAdmin,
  feedbackController.deleteFeedback
);

export default router;
