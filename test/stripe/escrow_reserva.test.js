import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  shouldUseEscrow,
  isEscrowDueForRelease,
} from "../../app/utils/stripeAuthWindow.js";
import {
  reservaCheckoutSessionOptions,
  reservaPaymentIntentOptions,
  reservaPaymentModeMetadata,
  isEscrowPaymentIntent,
} from "../../app/services/reservaPaymentService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-13T12:00:00Z");
const pricing = { application_fee_cents: 350, driver_price_cents: 1500 };

describe("Reservas con antelación: custodia vs preautorización", () => {
  it("usa custodia si el viaje está a más de 6 días", () => {
    assert.equal(shouldUseEscrow(new Date(now + 10 * DAY_MS), { now, thresholdDays: 6 }), true);
    assert.equal(shouldUseEscrow(new Date(now + 3 * DAY_MS), { now, thresholdDays: 6 }), false);
  });

  it("usa custodia si no se conoce la fecha del viaje (nunca caduca)", () => {
    assert.equal(shouldUseEscrow(null, { now }), true);
    assert.equal(shouldUseEscrow("fecha-invalida", { now }), true);
  });

  it("custodia: cobro automático sin transfer_data ni comisión", () => {
    const opts = reservaPaymentIntentOptions({
      pricing,
      destinationAccount: "acct_driver",
      escrow: true,
      idReserva: "res-1",
    });
    assert.equal(opts.capture_method, "automatic");
    assert.equal(opts.transfer_group, "reserva_res-1");
    assert.equal(opts.transfer_data, undefined);
    assert.equal(opts.application_fee_amount, undefined);
  });

  it("preautorización: destination charge con captura manual", (t) => {
    const opts = reservaPaymentIntentOptions({
      pricing,
      destinationAccount: "acct_driver",
      escrow: false,
      idReserva: "res-1",
    });
    assert.equal(opts.capture_method, "manual");
    assert.deepEqual(opts.transfer_data, { destination: "acct_driver" });
    assert.equal(opts.application_fee_amount, 350);
    // Stripe rechaza este parámetro dentro de payment_intent_data.
    assert.equal(opts.payment_method_options, undefined);
    // Solo se piden si la cuenta de Stripe las tiene habilitadas.
    delete process.env.STRIPE_EXTENDED_AUTHORIZATION;
    assert.deepEqual(reservaCheckoutSessionOptions({ escrow: false }), {});
    process.env.STRIPE_EXTENDED_AUTHORIZATION = "true";
    t.after(() => delete process.env.STRIPE_EXTENDED_AUTHORIZATION);
    assert.equal(
      reservaCheckoutSessionOptions({ escrow: false }).payment_method_options.card
        .request_extended_authorization,
      "if_available",
    );
    assert.deepEqual(reservaCheckoutSessionOptions({ escrow: true }), {});
  });

  it("marca el modo en metadata", () => {
    const md = reservaPaymentModeMetadata({ escrow: true, tripDate: "2027-01-10T08:00:00.000Z" });
    assert.equal(md.escrow, "true");
    assert.ok(isEscrowPaymentIntent({ metadata: md }));
    assert.equal(isEscrowPaymentIntent({ metadata: reservaPaymentModeMetadata({ escrow: false }) }), false);
  });

  it("libera la custodia solo tras la salida + margen y una única vez", () => {
    const base = {
      status: "succeeded",
      metadata: { escrow: "true", trip_date: new Date(now - 30 * 60 * 60 * 1000).toISOString() },
    };
    assert.equal(isEscrowDueForRelease(base, { now, graceHours: 24 }), true);
    assert.equal(isEscrowDueForRelease(base, { now, graceHours: 48 }), false);
    assert.equal(
      isEscrowDueForRelease({ ...base, metadata: { ...base.metadata, escrow_transfer_id: "tr_1" } }, { now, graceHours: 24 }),
      false,
    );
    assert.equal(isEscrowDueForRelease({ ...base, status: "processing" }, { now, graceHours: 24 }), false);
    assert.equal(
      isEscrowDueForRelease({ ...base, metadata: { ...base.metadata, escrow: "false" } }, { now, graceHours: 24 }),
      false,
    );
  });
});
