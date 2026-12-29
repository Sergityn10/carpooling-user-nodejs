/** Problemas de pago que necesitan atención de administración. */
export const INCIDENT_TYPES = Object.freeze({
  // El viaje se hizo, pero la retención caducó o se anuló: el pasajero no pagó.
  AUTHORIZATION_EXPIRED: "authorization_expired",
  CAPTURE_FAILED: "capture_failed",
  PAYMENT_FAILED: "payment_failed",
  // Hay dinero retenido o cobrado de una reserva cancelada.
  CHARGED_RESERVATION_CANCELED: "charged_reservation_canceled",
  DUPLICATE_PAYMENT: "duplicate_payment",
  // Cobrado al pasajero, pero sin transferir al conductor.
  DRIVER_TRANSFER_FAILED: "driver_transfer_failed",
});
export const INCIDENT_TYPE_VALUES = Object.freeze(Object.values(INCIDENT_TYPES));

export const INCIDENT_STATUS = Object.freeze({
  OPEN: "open",
  AWAITING_PAYMENT: "awaiting_payment", // enlace de recobro enviado
  RESOLVED: "resolved",
  DISMISSED: "dismissed", // cerrada a mano por un admin
});
export const ACTIVE_INCIDENT_STATUSES = Object.freeze([
  INCIDENT_STATUS.OPEN,
  INCIDENT_STATUS.AWAITING_PAYMENT,
]);

/** Con estas incidencias abiertas no se debe cobrar: hay que devolver. */
export const NO_CAPTURE_INCIDENT_TYPES = Object.freeze([
  INCIDENT_TYPES.CHARGED_RESERVATION_CANCELED,
  INCIDENT_TYPES.DUPLICATE_PAYMENT,
]);

/** Estados locales (payment_intents.state) agrupados como los ve un admin. */
export const PAYMENT_STATE_GROUPS = Object.freeze({
  pending: ["pending", "requires_payment_method", "requires_confirmation", "requires_action", "processing"],
  held: ["requires_capture", "checkout_completed"],
  charged: ["succeeded"],
  canceled: ["canceled"],
  refunded: ["refunded"],
});

export const ADMIN_PAYMENT_ACTIONS = Object.freeze([
  "sync",
  "capture",
  "release",
  "refund",
  "transfer",
  "recovery-link",
]);
