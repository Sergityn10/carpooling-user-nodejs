import AppError from "../utils/appError.js";
import catchAsync from "../utils/catchAsync.js";
import {
  getDiscoverFeed,
  getTrendingEvents,
  getUserInterests,
  setUserInterests,
} from "../services/eventDiscoveryService.js";

/**
 * GET /api/events/discover
 * Feed de eventos. Personalizado si hay sesión; para visitantes anónimos
 * (modo invitado) devuelve un feed genérico por proximidad, fecha y popularidad.
 */
const discoverEvents = catchAsync(async (req, res) => {
  const { lat, lng, radius, scope, page, limit } = req.query;

  const { events, pagination } = await getDiscoverFeed(req.user?.id ?? null, {
    lat,
    lng,
    radiusKm: radius,
    scope,
    page,
    limit,
  });

  return res.status(200).send({ status: "Success", events, pagination });
});

/**
 * GET /api/events/trending
 * Eventos con más participantes en los próximos 30 días (público).
 */
const trendingEvents = catchAsync(async (req, res) => {
  const events = await getTrendingEvents({ limit: req.query.limit });
  return res.status(200).send({ status: "Success", events });
});

/**
 * GET /api/user/me/interests
 */
const getMyInterests = catchAsync(async (req, res) => {
  const interests = await getUserInterests(req.user.id);
  return res.status(200).send({ status: "Success", interests });
});

/**
 * PUT /api/user/me/interests
 * Reemplaza la lista completa de intereses del usuario.
 */
const updateMyInterests = catchAsync(async (req, res, next) => {
  const interests = await setUserInterests(req.user.id, req.body.tag_ids);
  if (interests === null) {
    return next(
      new AppError(
        "Alguna de las etiquetas indicadas no existe.",
        400,
        "INVALID_TAG",
      ),
    );
  }
  return res.status(200).send({ status: "Success", interests });
});

export const discovery = {
  discoverEvents,
  trendingEvents,
  getMyInterests,
  updateMyInterests,
};
