import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import { methods as enterprise } from "../controllers/enterprise.js";
import { methods as walletConfig } from "../controllers/walletConfig.js";
import { methods as payment } from "../controllers/payment.js";
import { methods as account } from "../controllers/account.js";
import { adminPredictions } from "../controllers/adminPredictions.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import {
  predictionAccuracyQuerySchema,
  predictionEventsQuerySchema,
  uuidParamSchema,
} from "../schemas/adminPredictions.js";
import { adminPayments } from "../controllers/adminPayments.js";
import {
  paymentActionParamSchema,
  paymentBlockBodySchema,
  paymentIdParamSchema,
  paymentsQuerySchema,
  paymentsSummaryQuerySchema,
  reasonBodySchema,
} from "../schemas/adminPayments.js";

const router = Router();

// --- Enterprise Admin Management ---
router.post(
  "/enterprises",
  authorization.onlyAdmin,
  enterprise.createEnterpriseByAdmin,
);
router.get(
  "/enterprises",
  authorization.onlyAdmin,
  enterprise.getAllEnterprises,
);
router.get(
  "/enterprises/metrics",
  authorization.onlyAdmin,
  enterprise.getEnterpriseMetrics,
);
router.delete(
  "/enterprises/:id",
  authorization.onlyAdmin,
  enterprise.softDeleteEnterprise,
);
router.patch(
  "/enterprises/:id/restore",
  authorization.onlyAdmin,
  enterprise.restoreEnterprise,
);
router.patch(
  "/enterprises/:id/password",
  authorization.onlyAdmin,
  enterprise.adminResetPassword,
);

// --- Wallet Config (Admin) ---
router.get(
  "/wallet-config",
  authorization.onlyAdmin,
  walletConfig.listWalletConfigs,
);
router.get(
  "/wallet-config/:userId",
  authorization.onlyAdmin,
  walletConfig.getWalletConfig,
);
router.put(
  "/wallet-config/:userId",
  authorization.onlyAdmin,
  walletConfig.upsertWalletConfig,
);
router.patch(
  "/wallet-config/:userId/toggle",
  authorization.onlyAdmin,
  walletConfig.toggleWallet,
);
router.delete(
  "/wallet-config/:userId",
  authorization.onlyAdmin,
  walletConfig.resetWalletConfig,
);

// --- Admin Stripe Onboarding ---
router.get(
  "/stripe-connect/:userId",
  authorization.onlyAdmin,
  payment.adminGetStripeConnectAccount,
);
router.post(
  "/stripe-connect/:userId",
  authorization.onlyAdmin,
  payment.adminCreateStripeConnectAccount,
);
router.post(
  "/stripe-connect/:userId/account-link",
  authorization.onlyAdmin,
  payment.adminCreateAccountLink,
);
router.post(
  "/stripe-connect/:userId/login-link",
  authorization.onlyAdmin,
  payment.adminCreateLoginLink,
);

// --- Admin Accounts (Stripe Connect states) ---
router.get("/accounts", authorization.onlyAdmin, account.listAccounts);
router.post("/accounts", authorization.onlyAdmin, account.createAccount);
router.post(
  "/accounts/sync/:userId",
  authorization.onlyAdmin,
  account.syncAccountFromStripe,
);
router.get(
  "/accounts/:stripeAccountId",
  authorization.onlyAdmin,
  account.getAccount,
);
router.patch(
  "/accounts/:stripeAccountId",
  authorization.onlyAdmin,
  account.updateAccount,
);
router.delete(
  "/accounts/:stripeAccountId",
  authorization.onlyAdmin,
  account.deleteAccount,
);

// --- Predicciones (supervisión de prediction-service) ---
router.get(
  "/predictions/events",
  authorization.onlyAdmin,
  validateRequest(predictionEventsQuerySchema, "query"),
  adminPredictions.listEvents,
);
router.get(
  "/predictions/models",
  authorization.onlyAdmin,
  adminPredictions.getModels,
);
router.get(
  "/predictions/accuracy",
  authorization.onlyAdmin,
  validateRequest(predictionAccuracyQuerySchema, "query"),
  adminPredictions.getAccuracy,
);
router.post(
  "/predictions/train",
  authorization.onlyAdmin,
  adminPredictions.train,
);
router.post(
  "/predictions/events/:id/refresh",
  authorization.onlyAdmin,
  validateRequest(uuidParamSchema, "params"),
  adminPredictions.refreshEvent,
);

// --- Pagos de reservas e incidencias ---
router.get(
  "/payments",
  authorization.onlyAdmin,
  validateRequest(paymentsQuerySchema, "query"),
  adminPayments.list,
);
router.get(
  "/payments/summary",
  authorization.onlyAdmin,
  validateRequest(paymentsSummaryQuerySchema, "query"),
  adminPayments.summary,
);
router.get(
  "/payments/:id",
  authorization.onlyAdmin,
  validateRequest(paymentIdParamSchema, "params"),
  adminPayments.detail,
);
router.post(
  "/payments/:id/:action",
  authorization.onlyAdmin,
  validateRequest(paymentActionParamSchema, "params"),
  validateRequest(reasonBodySchema),
  adminPayments.action,
);
router.post(
  "/payment-incidents/:id/dismiss",
  authorization.onlyAdmin,
  validateRequest(uuidParamSchema, "params"),
  validateRequest(reasonBodySchema),
  adminPayments.dismiss,
);
router.patch(
  "/users/:id/payment-block",
  authorization.onlyAdmin,
  validateRequest(uuidParamSchema, "params"),
  validateRequest(paymentBlockBodySchema),
  adminPayments.block,
);

export default router;
