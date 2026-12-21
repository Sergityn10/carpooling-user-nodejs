import { z } from "zod";
import { PREDICTION_EVENT_KINDS } from "../constants/predictions.js";

export { uuidParamSchema } from "../middlewares/validateRequest.js";

const emptyToUndefined = (val) =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

/** GET /api/admin/predictions/events */
export const predictionEventsQuerySchema = z.object({
  scope: z.enum(["upcoming", "past"]).default("upcoming"),
  days: z.coerce.number().int().min(1).max(365).default(60),
  kind: z.preprocess(
    emptyToUndefined,
    z.enum(Object.values(PREDICTION_EVENT_KINDS)).optional(),
  ),
  q: z.preprocess(
    emptyToUndefined,
    z.string().trim().max(100, "La búsqueda no puede superar 100 caracteres.").optional(),
  ),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** GET /api/admin/predictions/accuracy */
export const predictionAccuracyQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(730).default(90),
});
