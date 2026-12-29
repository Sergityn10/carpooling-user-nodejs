import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import prisma from "../../app/lib/prisma.js";
import { cacheService } from "../../app/services/cacheService.js";
import { methods as payment } from "../../app/controllers/payment.js";

after(() => prisma.$disconnect().catch(() => {}));

describe("GET /cash-balance: accumulatedAmount", () => {
  const call = async () => {
    let body;
    const res = { set() {}, status: () => res, json: (b) => ((body = b), res) };
    await payment.getCashBalance(
      { user: { id: "u1", stripe_account: "acct_1" }, query: {}, headers: {} },
      res,
      (err) => assert.fail(err),
    );
    return body;
  };

  it("suma lo ganado, siempre al día aunque el saldo de Stripe esté en caché", async (t) => {
    let sum = 315;
    let where;
    const original = prisma.walletTransaction.aggregate;
    prisma.walletTransaction.aggregate = async (args) => {
      where = args.where;
      return { _sum: { amount: sum } };
    };
    t.after(() => (prisma.walletTransaction.aggregate = original));
    await cacheService.set(
      "stripe:balance:u1",
      JSON.stringify({ status: "Success", availableAmount: "0.00", pendingAmount: "3.15" }),
      "EX",
      60,
    );

    assert.deepEqual(await call(), {
      status: "Success",
      availableAmount: "0.00",
      pendingAmount: "3.15",
      accumulatedAmount: "3.15",
    });
    // Lo pagado como pasajero no resta.
    assert.deepEqual(where.type.in, ["reservation_revenue", "refund_reversal"]);
    assert.equal(where.user_id, "u1");

    sum = 1315;
    assert.equal((await call()).accumulatedAmount, "13.15");
    sum = null;
    assert.equal((await call()).accumulatedAmount, "0.00");
  });
});
