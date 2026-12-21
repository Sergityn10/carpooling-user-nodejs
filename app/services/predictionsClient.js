import dotenv from "dotenv";
import {
  PREDICTION_CLIENT_TIMEOUT_MS,
  PREDICTION_TRAIN_TIMEOUT_MS,
} from "../constants/predictions.js";

dotenv.config();

/**
 * Cliente HTTP de prediction-service (modelos-prediccion/prediction-service).
 * Nunca lanza: devuelve null si el servicio no responde o falla, para que la
 * app siga funcionando sin predicciones.
 */
function baseUrl() {
  return (process.env.PREDICTION_SERVICE_URL || "http://localhost:8000").replace(
    /\/+$/,
    "",
  );
}

async function request(
  label,
  method,
  path,
  { body, timeoutMs = PREDICTION_CLIENT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  try {
    const response = await fetchImpl(`${baseUrl()}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Service-Api-Key": process.env.INTERNAL_SERVICE_API_KEY || "",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      console.error(`[predictionsClient] ${label} → ${response.status}`);
      return null;
    }
    return await response.json();
  } catch (error) {
    console.error(
      `[predictionsClient] ${label} error:`,
      error?.message ?? error,
    );
    return null;
  }
}

async function predict(target, { eventId, kind }, { fetchImpl = fetch } = {}) {
  return request(
    `predict ${target} ${eventId}`,
    "POST",
    `/v1/predict/${encodeURIComponent(target)}`,
    { body: { event_id: eventId, kind }, fetchImpl },
  );
}

/** Campeón y métricas de backtest de cada objetivo (GET /v1/models). */
async function getModels({ fetchImpl = fetch } = {}) {
  return request("models", "GET", "/v1/models", { fetchImpl });
}

/** Reentrena un objetivo ya (POST /v1/train/:target). Puede tardar: timeout largo. */
async function train(target, { fetchImpl = fetch } = {}) {
  return request(
    `train ${target}`,
    "POST",
    `/v1/train/${encodeURIComponent(target)}`,
    { timeoutMs: PREDICTION_TRAIN_TIMEOUT_MS, fetchImpl },
  );
}

export const predictionsClient = { predict, getModels, train };
export default predictionsClient;
