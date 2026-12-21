import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/appError.js";
import { authorization } from "../middlewares/authorization.js";
import { enterpriseAuthorization } from "../middlewares/enterpriseAuthorization.js";
import {
  canViewEventPrediction,
  getParticipantsPrediction,
  resolveEventRef,
} from "../services/eventPredictionService.js";

async function resolveRequester(req) {
  let principal = null;
  try {
    principal =
      (await authorization.reviseBearer(req)) ||
      (await authorization.reviseCookie(req));
  } catch (_e) {
    principal = null;
  }
  // reviseBearer también puede devolver una empresa: solo los usuarios tienen role
  const user = principal && principal.role ? principal : null;
  const enterprise = (await enterpriseAuthorization.reviseEnterprise(req)) || null;
  return { user, enterprise };
}

/** GET /api/events/:id/prediction — previsión de participantes (organizador o admin). */
const getEventPrediction = catchAsync(async (req, res, next) => {
  const { user, enterprise } = await resolveRequester(req);
  if (!user && !enterprise) {
    return next(new AppError("No autorizado", 401, "UNAUTHORIZED"));
  }

  const ref = await resolveEventRef(req.params.id);
  if (!ref) {
    return next(new AppError("Event not found", 404, "EVENT_NOT_FOUND"));
  }
  if (!(await canViewEventPrediction({ user, enterprise, ref }))) {
    return next(
      new AppError(
        "Solo el organizador del evento puede ver su previsión",
        403,
        "PREDICTION_FORBIDDEN",
      ),
    );
  }

  const prediction = await getParticipantsPrediction(ref);
  if (!prediction) {
    return next(
      new AppError(
        "Previsión no disponible en este momento",
        503,
        "PREDICTION_UNAVAILABLE",
      ),
    );
  }
  return res.status(200).json({ status: "Success", data: prediction });
});

export const eventPredictions = { getEventPrediction };
