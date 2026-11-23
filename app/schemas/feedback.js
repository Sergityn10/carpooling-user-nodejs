import { z } from "zod";
import {
  FEEDBACK_CATEGORY_VALUES,
  FEEDBACK_STATUS_VALUES,
  ADMIN_ASSIGNABLE_STATUSES,
} from "../constants/feedback.js";
import { sanitizeText } from "../utils/sanitizer.js";

/**
 * Esquema de validación para la creación de feedback (usuarios y organizaciones)
 */
export const createFeedbackSchema = z.object({
  title: z
    .string({ required_error: "El título es obligatorio." })
    .min(3, "El título debe contener al menos 3 caracteres.")
    .max(150, "El título no puede exceder los 150 caracteres.")
    .transform((val) =>
      sanitizeText(val, { maxLength: 150, allowNewlines: false })
    )
    .refine((val) => val.length >= 3, {
      message: "El título debe contener al menos 3 caracteres válidos tras la sanitización.",
    }),

  category: z.enum(FEEDBACK_CATEGORY_VALUES, {
    message: `Categoría inválida. Valores permitidos: ${FEEDBACK_CATEGORY_VALUES.join(", ")}`,
  }),

  message: z
    .string({ required_error: "El mensaje de explicación es obligatorio." })
    .min(10, "El mensaje debe contener al menos 10 caracteres.")
    .max(1024, "El mensaje no puede superar los 1024 caracteres.")
    .transform((val) =>
      sanitizeText(val, { maxLength: 1024, allowNewlines: true })
    )
    .refine((val) => val.length >= 10, {
      message: "El mensaje debe contener al menos 10 caracteres válidos tras la sanitización.",
    }),
});

/**
 * Esquema de validación para actualización de estado por administradores.
 * Regla de negocio: El administrador no puede asignar directamente 'resolved',
 * ya que requiere la confirmación expresa del usuario emisor tras probar el cambio.
 */
export const updateFeedbackStatusSchema = z.object({
  status: z.enum(ADMIN_ASSIGNABLE_STATUSES, {
    message: `Estado inválido para asignación administrativa. Valores permitidos: ${ADMIN_ASSIGNABLE_STATUSES.join(
      ", "
    )}. El estado 'resolved' requiere obligatoriamente la confirmación del usuario emisor.`,
  }),
  admin_notes: z
    .string()
    .max(1000, "Las notas de administración no pueden exceder 1000 caracteres.")
    .optional()
    .nullable()
    .transform((val) =>
      val ? sanitizeText(val, { maxLength: 1000, allowNewlines: true }) : null
    ),
});

/**
 * Esquema para que el usuario emisor confirme que el cambio ha resuelto el problema
 */
export const confirmResolutionSchema = z.object({
  comment: z
    .string()
    .max(1024, "El comentario de confirmación no puede exceder 1024 caracteres.")
    .optional()
    .nullable()
    .transform((val) =>
      val ? sanitizeText(val, { maxLength: 1024, allowNewlines: true }) : null
    ),
});

/**
 * Esquema para que el usuario emisor indique que el cambio probado aún no resuelve el problema
 */
export const rejectResolutionSchema = z.object({
  reason: z
    .string({ required_error: "Debes explicar por qué el problema persiste." })
    .min(5, "La explicación debe contener al menos 5 caracteres.")
    .max(1024, "La explicación no puede exceder 1024 caracteres.")
    .transform((val) =>
      sanitizeText(val, { maxLength: 1024, allowNewlines: true })
    )
    .refine((val) => val.length >= 5, {
      message: "La explicación debe contener al menos 5 caracteres válidos tras la sanitización.",
    }),
});

/**
 * Esquema de filtros y paginación para la lista de feedbacks
 */
export const feedbackFilterQuerySchema = z.object({
  category: z.enum(FEEDBACK_CATEGORY_VALUES).optional(),
  status: z.enum(FEEDBACK_STATUS_VALUES).optional(),
  author_type: z.enum(["user", "enterprise"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
