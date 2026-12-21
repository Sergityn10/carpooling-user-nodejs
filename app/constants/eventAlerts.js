/**
 * Constantes compartidas del sistema de alertas de eventos.
 * El contrato `event.alert.matched` lo consume carpooling-notifications.
 */

export const EVENT_ALERT_TYPES = Object.freeze({
  TAG: "TAG",
  ZONE: "ZONE",
  ORGANIZER: "ORGANIZER",
});

/** Motivo por el que un usuario recibe el aviso (de mayor a menor prioridad). */
export const EVENT_ALERT_REASONS = Object.freeze({
  ENTERPRISE: "enterprise",
  ORGANIZER: "organizer",
  TAG: "tag",
  ZONE: "zone",
});

export const REASON_PRIORITY = Object.freeze({
  [EVENT_ALERT_REASONS.ENTERPRISE]: 4,
  [EVENT_ALERT_REASONS.ORGANIZER]: 3,
  [EVENT_ALERT_REASONS.TAG]: 2,
  [EVENT_ALERT_REASONS.ZONE]: 1,
});

export const EVENT_ALERT_MATCHED = "event.alert.matched";
export const EVENT_ALERT_NOTIFICATION_TYPE = "event_alert_matched";
export const EVENT_ALERT_CHANNELS = Object.freeze(["push", "email"]);
export const EVENT_ALERT_MAX_BATCH = 5000;
export const MAX_ALERTS_PER_USER = 20;
export const MIN_ZONE_RADIUS_KM = 1;
export const MAX_ZONE_RADIUS_KM = 300;

/** Origen del evento para la tabla de idempotencia. */
export const EVENT_KINDS = Object.freeze({
  PLATFORM: "platform_event",
  SERVICE: "service_event",
});

/** Estados de service_event que se consideran publicados (los draft no avisan). */
export const VISIBLE_SERVICE_EVENT_STATUSES = Object.freeze([
  "requested",
  "approved",
]);

export const ENTERPRISE_ALERTS_PREF_KEY = "event_alerts_enterprise";
