import catchAsync from "../utils/catchAsync.js";
import { EventAlertsService } from "../services/eventAlerts/eventAlertsService.js";

/** GET /api/event-alerts */
const listMyAlerts = catchAsync(async (req, res) => {
  const alerts = await EventAlertsService.listUserAlerts(req.user.id);
  return res.status(200).send({ status: "Success", alerts });
});

/** POST /api/event-alerts */
const createAlert = catchAsync(async (req, res) => {
  const { alert, created } = await EventAlertsService.createUserAlert(
    req.user.id,
    req.body,
  );
  return res.status(created ? 201 : 200).send({ status: "Success", alert });
});

/** PATCH /api/event-alerts/:id/active */
const setAlertActive = catchAsync(async (req, res) => {
  const alert = await EventAlertsService.setUserAlertActive(
    req.user.id,
    req.params.id,
    req.body.active,
  );
  return res.status(200).send({ status: "Success", alert });
});

/** DELETE /api/event-alerts/:id */
const deleteAlert = catchAsync(async (req, res) => {
  await EventAlertsService.deleteUserAlert(req.user.id, req.params.id);
  return res.status(204).send();
});

export const eventAlerts = {
  listMyAlerts,
  createAlert,
  setAlertActive,
  deleteAlert,
};
