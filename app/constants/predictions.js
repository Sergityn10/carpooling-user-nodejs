export const PREDICTION_TARGETS = Object.freeze({
  PARTICIPANTS: "participants",
});

export const PREDICTION_EVENT_KINDS = Object.freeze({
  PLATFORM: "platform_event",
  SERVICE: "service_event",
});

// Una predicción guardada se reutiliza durante este tiempo antes de pedir otra.
export const PREDICTION_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const PREDICTION_CLIENT_TIMEOUT_MS = 5000;
// Reentrenar hace backtest de todos los candidatos: puede tardar bastante.
export const PREDICTION_TRAIN_TIMEOUT_MS = 120_000;

// Tramos de horizonte (días que faltan) para medir el error. Mismos que
// prediction-service (app/core/evaluation.py, HORIZON_BUCKETS): (low, high].
export const PREDICTION_HORIZON_BUCKETS = Object.freeze([
  { label: "<=1d", low: -Infinity, high: 1 },
  { label: "1-3d", low: 1, high: 3 },
  { label: "3-7d", low: 3, high: 7 },
  { label: "7-14d", low: 7, high: 14 },
  { label: "14-30d", low: 14, high: 30 },
  { label: ">30d", low: 30, high: Infinity },
]);

// Refresco periódico de las predicciones de eventos próximos.
export const PREDICTION_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const PREDICTION_REFRESH_WINDOW_DAYS = 60;
export const PREDICTION_REFRESH_BATCH = 200;

// Roles de miembro que pueden ver la previsión de los eventos de su empresa.
export const PREDICTION_MEMBER_ROLES = Object.freeze(["ADMIN", "MANAGER"]);

export const PARTICIPATION_ACTIONS = Object.freeze({
  JOIN: "join",
  LEAVE: "leave",
});
