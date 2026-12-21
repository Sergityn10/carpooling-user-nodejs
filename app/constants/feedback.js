/**
 * Constantes y Metadatos de Feedback para YouConnext
 * Buenas prácticas: objetos inmutables con Object.freeze
 */

export const FEEDBACK_CATEGORIES = Object.freeze({
  BUG: "bug",
  IMPROVEMENT: "improvement",
  USABILITY: "usability",
  PERFORMANCE: "performance",
  SERVICE: "service",
  ORGANIZATION: "organization",
  OTHER: "other",
});

export const FEEDBACK_CATEGORY_VALUES = Object.freeze(
  Object.values(FEEDBACK_CATEGORIES)
);

/**
 * Estados del Ciclo de Vida del Feedback
 * 1. submitted: enviado por el usuario
 * 2. received: recibido y clasificado por el admin
 * 3. in_progress: en desarrollo o corrección técnica
 * 4. pending_verification: cambio realizado, esperando verificación del usuario
 * 5. resolved: confirmado por el usuario como resuelto
 * 6. discarded: descartado con motivo
 */
export const FEEDBACK_STATUS = Object.freeze({
  SUBMITTED: "submitted",
  RECEIVED: "received",
  IN_PROGRESS: "in_progress",
  PENDING_VERIFICATION: "pending_verification",
  RESOLVED: "resolved",
  DISCARDED: "discarded",
});

export const FEEDBACK_STATUS_VALUES = Object.freeze(
  Object.values(FEEDBACK_STATUS)
);

// Estados que el administrador puede asignar directamente desde el panel
export const ADMIN_ASSIGNABLE_STATUSES = Object.freeze([
  FEEDBACK_STATUS.RECEIVED,
  FEEDBACK_STATUS.IN_PROGRESS,
  FEEDBACK_STATUS.PENDING_VERIFICATION,
  FEEDBACK_STATUS.DISCARDED,
]);

export const FEEDBACK_STATUS_META = Object.freeze({
  [FEEDBACK_STATUS.SUBMITTED]: {
    label: "Enviado",
    description: "Feedback enviado por el usuario, pendiente de revisión inicial.",
    color: "#6c757d",
  },
  [FEEDBACK_STATUS.RECEIVED]: {
    label: "Recibido",
    description: "Reporte revisado y clasificado por el equipo de YouConnext.",
    color: "#17a2b8",
  },
  [FEEDBACK_STATUS.IN_PROGRESS]: {
    label: "En progreso",
    description: "El equipo técnico está trabajando en la solución o mejora.",
    color: "#ffc107",
  },
  [FEEDBACK_STATUS.PENDING_VERIFICATION]: {
    label: "Cambio realizado (Pendiente de verificación)",
    description:
      "Se ha desplegado un cambio. Esperando confirmación del usuario que lo reportó.",
    color: "#fd7e14",
  },
  [FEEDBACK_STATUS.RESOLVED]: {
    label: "Resuelto",
    description: "Solución verificada y confirmada con éxito por el usuario.",
    color: "#28a745",
  },
  [FEEDBACK_STATUS.DISCARDED]: {
    label: "Descartado",
    description: "Propuesta desestimada o reporte no reproducible.",
    color: "#dc3545",
  },
});

export const FEEDBACK_SECTION_META = Object.freeze({
  title: "Buzón de Sugerencias y Feedback",
  description:
    "Tu opinión es fundamental para nosotros. Envíanos tus comentarios, reportes de fallos o propuestas de nuevas funciones para seguir mejorando YouConnext.",
  maxMessageLength: 1024,
  maxTitleLength: 150,
  categories: [
    {
      id: FEEDBACK_CATEGORIES.BUG,
      label: "Reportar un fallo",
      description: "Informa sobre errores técnicos, pantallas rotas o mal funcionamiento.",
      icon: "bug",
    },
    {
      id: FEEDBACK_CATEGORIES.IMPROVEMENT,
      label: "Propuesta de mejora",
      description: "Sugiere nuevas características o ideas para la plataforma.",
      icon: "lightbulb",
    },
    {
      id: FEEDBACK_CATEGORIES.USABILITY,
      label: "Experiencia de uso (Diseño)",
      description: "Comenta sobre la navegación, facilidad de uso o diseño visual.",
      icon: "sparkles",
    },
    {
      id: FEEDBACK_CATEGORIES.PERFORMANCE,
      label: "Rendimiento y velocidad",
      description: "Reporta tiempos de carga lentos o problemas de respuesta.",
      icon: "gauge",
    },
    {
      id: FEEDBACK_CATEGORIES.SERVICE,
      label: "Servicio de Carpooling",
      description: "Feedback relacionado con reservas, cancelaciones o trayectos.",
      icon: "car",
    },
    {
      id: FEEDBACK_CATEGORIES.ORGANIZATION,
      label: "Gestión Corporativa",
      description: "Específico para administradores y empleados de organizaciones.",
      icon: "building",
    },
    {
      id: FEEDBACK_CATEGORIES.OTHER,
      label: "Otros comentarios",
      description: "Cualquier otra inquietud o mensaje general.",
      icon: "message-square",
    },
  ],
});
