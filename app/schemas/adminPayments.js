import { z } from "zod";
import {
  ADMIN_PAYMENT_ACTIONS,
  INCIDENT_TYPE_VALUES,
  PAYMENT_STATE_GROUPS,
} from "../constants/payments.js";

const emptyToUndefined = (val) =>
  typeof val === "string" && val.trim() === "" ? undefined : val;
const optional = (schema) => z.preprocess(emptyToUndefined, schema.optional());

const reason = z
  .string("El motivo es obligatorio.")
  .trim()
  .min(3, "El motivo debe tener al menos 3 caracteres.")
  .max(500, "El motivo no puede superar 500 caracteres.");

/** GET /api/admin/payments */
export const paymentsQuerySchema = z.object({
  // attention: solo pagos con una incidencia activa
  scope: z.enum(["attention", "all"]).default("all"),
  user_id: optional(z.string().uuid()),
  trip_id: optional(z.string().max(36)),
  // Uno o varios ids separados por comas
  reservation_ids: optional(
    z
      .string()
      .transform((v) => [...new Set(v.split(",").map((id) => id.trim()).filter(Boolean))])
      .pipe(z.array(z.string().max(255)).min(1).max(100)),
  ),
  state: optional(z.enum(Object.keys(PAYMENT_STATE_GROUPS))),
  incident_type: optional(z.enum(INCIDENT_TYPE_VALUES)),
  from: optional(z.coerce.date()),
  to: optional(z.coerce.date()),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** GET /api/admin/payments/summary */
export const paymentsSummaryQuerySchema = z.object({
  user_id: optional(z.string().uuid()),
});

export const paymentIdParamSchema = z.object({
  id: z.string().regex(/^(pi|cs)_[A-Za-z0-9_]+$/, "Identificador de pago no válido."),
});

export const paymentActionParamSchema = z.object({
  id: z.string().regex(/^pi_[A-Za-z0-9_]+$/, "Este pago aún no existe en Stripe."),
  action: z.enum(ADMIN_PAYMENT_ACTIONS),
});

export const reasonBodySchema = z.object({ reason });

/** PATCH /api/admin/users/:id/payment-block */
export const paymentBlockBodySchema = z.object({ blocked: z.boolean(), reason });
