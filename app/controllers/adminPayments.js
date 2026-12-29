import catchAsync from "../utils/catchAsync.js";
import {
  dismissIncident,
  getPaymentDetail,
  getSummary,
  listPayments,
  performAction,
  setPaymentBlock,
} from "../services/adminPaymentsService.js";

/** Gestión de pagos de reservas y sus incidencias (solo admin). */

const adminToken = (req) =>
  req.headers.authorization?.split(" ")[1] || req.cookies?.access_token || null;

/** GET /api/admin/payments */
const list = catchAsync(async (req, res) => {
  const result = await listPayments(req.query);
  return res.status(200).json({ status: "Success", ...result });
});

/** GET /api/admin/payments/summary */
const summary = catchAsync(async (req, res) => {
  const data = await getSummary(req.query);
  return res.status(200).json({ status: "Success", data });
});

/** GET /api/admin/payments/:id */
const detail = catchAsync(async (req, res) => {
  const data = await getPaymentDetail(req.params.id, { adminToken: adminToken(req) });
  return res.status(200).json({ status: "Success", data });
});

/** POST /api/admin/payments/:id/:action */
const action = catchAsync(async (req, res) => {
  const { detail: _detail, ...result } = await performAction({
    ...req.params,
    reason: req.body.reason,
    adminId: String(req.user.id),
    adminToken: adminToken(req),
  });
  return res.status(200).json({ status: "Success", data: result });
});

/** POST /api/admin/payment-incidents/:id/dismiss */
const dismiss = catchAsync(async (req, res) => {
  await dismissIncident({
    id: req.params.id,
    reason: req.body.reason,
    adminId: String(req.user.id),
  });
  return res.status(200).json({ status: "Success" });
});

/** PATCH /api/admin/users/:id/payment-block */
const block = catchAsync(async (req, res) => {
  const data = await setPaymentBlock({
    userId: req.params.id,
    ...req.body,
    adminId: String(req.user.id),
  });
  return res.status(200).json({ status: "Success", data });
});

export const adminPayments = { list, summary, detail, action, dismiss, block };
