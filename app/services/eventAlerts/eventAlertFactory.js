import AppError from "../../utils/appError.js";
import { GeoPoint } from "../../utils/geoPoint.js";
import {
  EVENT_ALERT_TYPES,
  MIN_ZONE_RADIUS_KM,
  MAX_ZONE_RADIUS_KM,
} from "../../constants/eventAlerts.js";

function validationError(message) {
  return new AppError(message, 400, "VALIDATION_ERROR");
}

function cleanLabel(label) {
  if (typeof label !== "string") return null;
  const trimmed = label.trim().slice(0, 255);
  return trimmed.length > 0 ? trimmed : null;
}

const EMPTY = Object.freeze({
  tag_id: null,
  organizer_id: null,
  center_lat: null,
  center_lng: null,
  radius_km: null,
  min_lat: null,
  max_lat: null,
  min_lng: null,
  max_lng: null,
});

const BUILDERS = {
  [EVENT_ALERT_TYPES.TAG]: ({ tag_id, label }) => {
    if (!Number.isInteger(tag_id) || tag_id <= 0) {
      throw validationError("tag_id debe ser un entero positivo.");
    }
    return { ...EMPTY, type: EVENT_ALERT_TYPES.TAG, tag_id, label: cleanLabel(label) };
  },

  [EVENT_ALERT_TYPES.ORGANIZER]: ({ organizer_id, label }) => {
    if (typeof organizer_id !== "string" || organizer_id.trim().length === 0) {
      throw validationError("organizer_id es obligatorio.");
    }
    return {
      ...EMPTY,
      type: EVENT_ALERT_TYPES.ORGANIZER,
      organizer_id: organizer_id.trim(),
      label: cleanLabel(label),
    };
  },

  [EVENT_ALERT_TYPES.ZONE]: ({ lat, lng, radius_km, label }) => {
    let center;
    try {
      center = new GeoPoint(lat, lng);
    } catch (err) {
      throw validationError(err.message);
    }
    const radius = Number(radius_km);
    if (
      !Number.isFinite(radius) ||
      radius < MIN_ZONE_RADIUS_KM ||
      radius > MAX_ZONE_RADIUS_KM
    ) {
      throw validationError(
        `radius_km debe estar entre ${MIN_ZONE_RADIUS_KM} y ${MAX_ZONE_RADIUS_KM}.`,
      );
    }
    const bbox = center.getBoundingBox(radius);
    return {
      ...EMPTY,
      type: EVENT_ALERT_TYPES.ZONE,
      center_lat: center.lat,
      center_lng: center.lng,
      radius_km: radius,
      min_lat: bbox.minLat,
      max_lat: bbox.maxLat,
      min_lng: bbox.minLng,
      max_lng: bbox.maxLng,
      label: cleanLabel(label),
    };
  },
};

/**
 * Patrón Factory: valida y normaliza el payload persistible de una EventAlert
 * según su tipo (STI). Para ZONE precalcula el bounding box, de modo que el
 * matcher pueda prefiltrar con comparaciones de rango indexadas.
 */
export class EventAlertFactory {
  static createPayload(input) {
    if (!input || typeof input !== "object") {
      throw validationError("El cuerpo de la petición es inválido.");
    }
    const builder = BUILDERS[input.type];
    if (!builder) {
      throw validationError(
        `Tipo de alerta inválido. Valores permitidos: ${Object.values(EVENT_ALERT_TYPES).join(", ")}`,
      );
    }
    return builder(input);
  }
}
