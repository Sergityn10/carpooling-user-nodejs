import { z } from "zod";
import {
  MIN_ZONE_RADIUS_KM,
  MAX_ZONE_RADIUS_KM,
} from "../constants/eventAlerts.js";

const label = z.string().trim().max(255).optional();

/**
 * Body de POST /api/event-alerts (unión discriminada por `type`).
 */
export const createEventAlertSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("TAG"),
    tag_id: z.number().int().positive(),
    label,
  }),
  z.object({
    type: z.literal("ORGANIZER"),
    organizer_id: z.string().uuid("organizer_id debe ser un UUID válido."),
    label,
  }),
  z.object({
    type: z.literal("ZONE"),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    radius_km: z.number().min(MIN_ZONE_RADIUS_KM).max(MAX_ZONE_RADIUS_KM),
    label,
  }),
]);

/**
 * Body de PATCH /api/event-alerts/:id/active
 */
export const setEventAlertActiveSchema = z.object({
  active: z.boolean(),
});
