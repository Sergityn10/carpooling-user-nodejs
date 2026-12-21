import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldAutoCapture } from "../../app/utils/stripeAuthWindow.js";

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const now = Date.parse("2026-12-13T12:00:00Z");
const nowSec = now / 1000;

function pi({ status = "requires_capture", createdAgoDays = 0, captureBeforeIn } = {}) {
  return {
    id: "pi_test",
    status,
    created: nowSec - createdAgoDays * DAY,
    latest_charge:
      captureBeforeIn === undefined
        ? "ch_test"
        : {
            id: "ch_test",
            payment_method_details: {
              card: { capture_before: nowSec + captureBeforeIn },
            },
          },
  };
}

const opts = { now, thresholdDays: 5, safetyMarginHours: 36 };

describe("shouldAutoCapture (ventana de preautorización de Stripe)", () => {
  it("no captura pagos que no están en requires_capture", () => {
    assert.equal(shouldAutoCapture(pi({ status: "succeeded", createdAgoDays: 6 }), opts), false);
    assert.equal(shouldAutoCapture(pi({ status: "requires_payment_method", createdAgoDays: 6 }), opts), false);
  });

  it("usa capture_before de Stripe cuando está disponible", () => {
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 6, captureBeforeIn: 3 * DAY }), opts), false);
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 1, captureBeforeIn: 30 * HOUR }), opts), true);
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 6, captureBeforeIn: -HOUR }), opts), true);
  });

  it("respeta la autorización extendida (capture_before a 30 días)", () => {
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 10, captureBeforeIn: 20 * DAY }), opts), false);
  });

  it("sin capture_before, usa la antigüedad del PaymentIntent", () => {
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 4 }), opts), false);
    assert.equal(shouldAutoCapture(pi({ createdAgoDays: 5.1 }), opts), true);
  });
});
