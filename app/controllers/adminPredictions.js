import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/appError.js";
import { PREDICTION_TARGETS } from "../constants/predictions.js";
import { predictionsClient } from "../services/predictionsClient.js";
import {
  getAccuracyReport,
  listPastPredictions,
  listUpcomingPredictions,
} from "../services/adminPredictionsService.js";
import {
  refreshPrediction,
  resolveEventRef,
  toPredictionDto,
} from "../services/eventPredictionService.js";

/**
 * Endpoints de supervisión de predicciones (solo admin).
 * El navegador nunca habla con prediction-service: la API key de servicio no
 * sale del backend, así que estos endpoints hacen de intermediarios.
 */
export function buildAdminPredictionsController({
  client = predictionsClient,
  service = { listUpcomingPredictions, listPastPredictions, getAccuracyReport },
  refresh = refreshPrediction,
  resolveRef = resolveEventRef,
} = {}) {
  /** GET /api/admin/predictions/events?scope=upcoming|past */
  const listEvents = catchAsync(async (req, res) => {
    const { scope, ...params } = req.query;
    const result =
      scope === "past"
        ? await service.listPastPredictions(params)
        : await service.listUpcomingPredictions(params);
    return res.status(200).json({ status: "Success", scope, ...result });
  });

  /** GET /api/admin/predictions/models */
  const getModels = catchAsync(async (_req, res) => {
    const models = await client.getModels();
    return res.status(200).json({
      status: "Success",
      data: { online: models !== null, models: models ?? null },
    });
  });

  /** GET /api/admin/predictions/accuracy?days=90 */
  const getAccuracy = catchAsync(async (req, res) => {
    const report = await service.getAccuracyReport({ days: req.query.days });
    return res.status(200).json({ status: "Success", data: report });
  });

  /** POST /api/admin/predictions/train */
  const train = catchAsync(async (_req, res, next) => {
    const result = await client.train(PREDICTION_TARGETS.PARTICIPANTS);
    if (!result) {
      return next(
        new AppError(
          "El servicio de predicción no está disponible o el entrenamiento falló",
          503,
          "PREDICTION_SERVICE_UNAVAILABLE",
        ),
      );
    }
    return res.status(200).json({
      status: "Success",
      data: {
        target: result.target,
        champion: result.model_type,
        version: result.version,
        trained_at: result.trained_at,
        n_entities: result.n_entities,
        n_rows: result.n_rows,
        source: result.source,
        candidates: result.candidates ?? [],
        backtest: result.backtest ?? {},
      },
    });
  });

  /** POST /api/admin/predictions/events/:id/refresh */
  const refreshEvent = catchAsync(async (req, res, next) => {
    const ref = await resolveRef(req.params.id);
    if (!ref) {
      return next(new AppError("Event not found", 404, "EVENT_NOT_FOUND"));
    }
    const row = await refresh(ref);
    if (!row) {
      return next(
        new AppError(
          "Previsión no disponible en este momento",
          503,
          "PREDICTION_UNAVAILABLE",
        ),
      );
    }
    return res
      .status(200)
      .json({ status: "Success", data: toPredictionDto(row) });
  });

  return { listEvents, getModels, getAccuracy, train, refreshEvent };
}

export const adminPredictions = buildAdminPredictionsController();
