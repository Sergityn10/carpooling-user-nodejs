import { z } from "zod";

const optionalNumber = (schema) =>
  z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? undefined : v),
    schema.optional(),
  );

/**
 * Query de GET /api/events/discover
 */
export const discoverQuerySchema = z
  .object({
    lat: optionalNumber(z.coerce.number().min(-90).max(90)),
    lng: optionalNumber(z.coerce.number().min(-180).max(180)),
    radius: optionalNumber(z.coerce.number().min(1).max(500)),
    scope: z.enum(["all", "enterprise"]).default("all"),
    page: optionalNumber(z.coerce.number().int().min(1)).default(1),
    limit: optionalNumber(z.coerce.number().int().min(1).max(100)).default(20),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), {
    message: "lat y lng deben enviarse juntos.",
    path: ["lat"],
  });

/**
 * Query de GET /api/events/trending
 */
export const trendingQuerySchema = z.object({
  limit: optionalNumber(z.coerce.number().int().min(1).max(50)).default(10),
});

/**
 * Body de PUT /api/user/me/interests
 */
export const updateInterestsSchema = z.object({
  tag_ids: z
    .array(z.number().int().positive(), {
      message: "tag_ids debe ser una lista de identificadores de etiqueta.",
    })
    .max(20, "Puedes seleccionar como máximo 20 intereses."),
});
