import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import { INCIDENT_TYPES } from "../../app/constants/payments.js";
import {
  dismissIncident,
  getAllowedActions,
} from "../../app/services/adminPaymentsService.js";
import { paymentRole, assertPaymentsAllowed } from "../../app/services/paymentAccessService.js";
import { localStateFromStripe } from "../../app/services/paymentReconciliationService.js";
import { reservaPaymentStatus } from "../../app/controllers/webhook.js";
import {
  paymentActionParamSchema,
  paymentsQuerySchema,
  reasonBodySchema,
} from "../../app/schemas/adminPayments.js";
import prisma from "../../app/lib/prisma.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import rabbitmqConsumer from "../../app/lib/rabbitmqConsumer.js";

after(async () => {
  await rabbitmq.close().catch(() => {});
  await rabbitmqConsumer.close?.().catch(() => {});
  await prisma.$disconnect().catch(() => {});
});

const pi = (over = {}) => ({ id: "pi_1", metadata: {}, latest_charge: {}, ...over });
const incident = (type, status = "open") => ({ type, status });
const escrow = (over = {}) =>
  pi({ status: "succeeded", metadata: { escrow: "true", ...over } });

describe("Acciones de admin según el estado en Stripe", () => {
  it("retenido: cobrar o liberar", () => {
    assert.deepEqual(getAllowedActions(pi({ status: "requires_capture" })), [
      "sync",
      "capture",
      "release",
    ]);
  });

  it("no deja cobrar una reserva cancelada ni un pago duplicado", () => {
    for (const type of [INCIDENT_TYPES.CHARGED_RESERVATION_CANCELED, INCIDENT_TYPES.DUPLICATE_PAYMENT]) {
      const actions = getAllowedActions(pi({ status: "requires_capture" }), {
        incidents: [incident(type)],
      });
      assert.deepEqual(actions, ["sync", "release"]);
      assert.ok(
        !getAllowedActions(escrow(), { incidents: [incident(type)], tripStatus: "finalizado" }).includes("transfer"),
      );
    }
  });

  it("cobrado: reembolsar; reembolsado: nada más", () => {
    assert.deepEqual(getAllowedActions(pi({ status: "succeeded" })), ["sync", "refund"]);
    assert.deepEqual(
      getAllowedActions(pi({ status: "succeeded", latest_charge: { refunded: true } })),
      ["sync"],
    );
  });

  it("custodia: solo se transfiere una vez y con el viaje finalizado", () => {
    const can = (p, tripStatus) => getAllowedActions(p, { tripStatus }).includes("transfer");
    assert.equal(can(escrow(), "finalizado"), true);
    assert.equal(can(escrow(), "programado"), false);
    assert.equal(can(escrow(), "cancelado"), false);
    assert.equal(can(escrow(), null), false);
    assert.equal(can(escrow({ escrow_transfer_id: "tr_1" }), "finalizado"), false);
  });

  it("el enlace de recobro exige que el viaje se hiciera y siga sin pagar", () => {
    const can = (...incidents) =>
      getAllowedActions(pi({ status: "canceled" }), { incidents }).includes("recovery-link");
    assert.equal(can(), false);
    assert.equal(can(incident(INCIDENT_TYPES.PAYMENT_FAILED)), false);
    assert.equal(can(incident(INCIDENT_TYPES.AUTHORIZATION_EXPIRED)), true);
    assert.equal(can(incident(INCIDENT_TYPES.AUTHORIZATION_EXPIRED, "awaiting_payment")), true);
    assert.equal(can(incident(INCIDENT_TYPES.AUTHORIZATION_EXPIRED, "resolved")), false);
    assert.equal(can(incident(INCIDENT_TYPES.AUTHORIZATION_EXPIRED, "dismissed")), false);
  });
});

describe("Estados de Stripe", () => {
  it("una retención liberada no es un reembolso", () => {
    assert.equal(localStateFromStripe(pi({ status: "canceled", latest_charge: { refunded: true } })), "canceled");
    assert.equal(localStateFromStripe(pi({ status: "succeeded", latest_charge: { refunded: true } })), "refunded");
  });

  it("solo hay dinero si está retenido o cobrado", () => {
    assert.equal(reservaPaymentStatus("requires_capture"), "authorized");
    assert.equal(reservaPaymentStatus("succeeded"), "captured");
    for (const s of ["processing", "requires_payment_method", "canceled", undefined]) {
      assert.equal(reservaPaymentStatus(s), null);
    }
  });
});

describe("Permisos sobre un pago", () => {
  const payment = pi({
    customer: "cus_1",
    metadata: { id_user: "u1", recipient_user_id: "u2", destination_account: "acct_2" },
  });
  it("distingue pagador, conductor, admin y ajeno", () => {
    assert.equal(paymentRole(payment, { id: "u1" }), "payer");
    assert.equal(paymentRole(payment, { id: "u2" }), "driver");
    assert.equal(paymentRole(payment, { id: "u3" }), null);
    assert.equal(paymentRole(payment, { id: "u3", role: { name: "admin" } }), "admin");
    assert.equal(paymentRole(payment, null), null);
  });
  it("no confunde cuentas vacías con una coincidencia", () => {
    assert.equal(
      paymentRole(pi({ customer: null }), { id: "u3", stripe_customer_account: null, stripe_account: null }),
      null,
    );
  });
});

describe("Bloqueo y cierre", () => {
  it("bloquea solo si el admin lo ha activado", async (t) => {
    let config = null;
    const original = prisma.walletConfig.findUnique;
    prisma.walletConfig.findUnique = async () => config;
    t.after(() => (prisma.walletConfig.findUnique = original));

    await assertPaymentsAllowed("u1");
    config = { payments_enabled: true };
    await assertPaymentsAllowed("u1");
    config = { payments_enabled: false };
    await assert.rejects(assertPaymentsAllowed("u1"), { statusCode: 403, errorCode: "PAYMENTS_BLOCKED" });
  });

  it("no cierra dos veces la misma incidencia", async (t) => {
    const original = prisma.paymentIncident.findUnique;
    prisma.paymentIncident.findUnique = async () => ({ id: "i1", status: "resolved" });
    t.after(() => (prisma.paymentIncident.findUnique = original));
    await assert.rejects(dismissIncident({ id: "i1", reason: "x", adminId: "a" }), {
      errorCode: "INCIDENT_CLOSED",
    });
  });
});

describe("Validación", () => {
  it("exige motivo e identificadores válidos", () => {
    assert.equal(reasonBodySchema.safeParse({}).success, false);
    assert.equal(reasonBodySchema.safeParse({ reason: "  " }).success, false);
    assert.equal(paymentActionParamSchema.safeParse({ id: "cs_1", action: "sync" }).success, false);
    assert.equal(paymentActionParamSchema.safeParse({ id: "pi_1", action: "mark-paid" }).success, false);
    assert.equal(paymentActionParamSchema.safeParse({ id: "pi_1", action: "refund" }).success, true);
  });
  it("normaliza los filtros vacíos y las listas de reservas", () => {
    const q = paymentsQuerySchema.parse({ state: "", reservation_ids: "a, b,a,", page: "2" });
    assert.equal(q.state, undefined);
    assert.deepEqual(q.reservation_ids, ["a", "b"]);
    assert.equal(q.page, 2);
    assert.equal(paymentsQuerySchema.safeParse({ limit: "500" }).success, false);
  });
});
