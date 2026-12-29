import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import prisma from "../../app/lib/prisma.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import rabbitmqConsumer from "../../app/lib/rabbitmqConsumer.js";
import { reversePaymentInWallet } from "../../app/services/paymentLedgerService.js";
import { openIncident } from "../../app/services/paymentIncidentsService.js";
import { upsertPaymentIntentRow } from "../../app/controllers/webhook.js";
import { handlePaymentIssue } from "../../app/listeners/paymentIssueListener.js";

after(async () => {
  await rabbitmq.close().catch(() => {});
  await rabbitmqConsumer.close?.().catch(() => {});
  await prisma.$disconnect().catch(() => {});
});

/** Sustituye métodos de Prisma y los restaura al acabar cada test. */
const restore = [];
const stub = (target, method, fn) => {
  const original = target[method];
  target[method] = fn;
  restore.push(() => (target[method] = original));
};
afterEach(() => {
  while (restore.length) restore.pop()();
});

describe("Reversión de un pago en el monedero", () => {
  let entries, balances;
  beforeEach(() => {
    const entry = (type, account, amount) => ({
      type, amount, wallet_account_id: account, user_id: account, currency: "eur", id_reserva: "r1",
    });
    entries = [
      entry("reservation_payment", "pasajero", -1193),
      entry("reservation_revenue", "conductor", 1000),
      entry("commision", "plataforma", 150),
    ];
    balances = { pasajero: -1193, conductor: 1000, plataforma: 150 };
    const tx = {
      $queryRaw: async () => [],
      walletTransaction: {
        findMany: async () => [...entries],
        create: async ({ data }) => entries.push(data),
      },
      walletAccount: {
        update: async ({ where, data }) => {
          balances[where.id] += data.balance.increment;
          return { balance: balances[where.id] };
        },
      },
    };
    stub(prisma, "$transaction", async (fn) => fn(tx));
  });

  it("deja a todos a cero y repetirla no cambia nada", async () => {
    assert.equal(await reversePaymentInWallet("pi_1"), 3);
    assert.deepEqual(balances, { pasajero: 0, conductor: 0, plataforma: 0 });
    assert.equal(await reversePaymentInWallet("pi_1"), 0);
    assert.deepEqual(balances, { pasajero: 0, conductor: 0, plataforma: 0 });
  });

  it("solo revierte lo que se apuntó (custodia sin liberar)", async () => {
    entries.splice(1);
    assert.equal(await reversePaymentInWallet("pi_1"), 1);
    assert.deepEqual(balances, { pasajero: 0, conductor: 1000, plataforma: 150 });
  });
});

describe("Incidencias", () => {
  const withExisting = (existing) => {
    const updates = [];
    stub(prisma.paymentIncident, "findUnique", async () => existing);
    stub(prisma.paymentIncident, "update", async ({ data }) => (updates.push(data), { ...existing, ...data }));
    return updates;
  };
  const open = (type) => openIncident({ paymentIntentId: "pi_1", type, error: "x" });

  it("no reabre lo que cerró un admin", async () => {
    const updates = withExisting({ id: "i1", status: "dismissed" });
    await open("capture_failed");
    assert.equal(updates.length, 0);
  });

  it("no reabre una deuda pagada, pero sí un cobro que vuelve a fallar", async () => {
    const updates = withExisting({ id: "i1", status: "resolved" });
    await open("authorization_expired");
    assert.equal(updates.length, 0);
    await open("capture_failed");
    assert.equal(updates[0].status, "open");
  });

  it("ignora avisos de trayectos desconocidos o incompletos", async () => {
    assert.equal(await handlePaymentIssue({ data: { type: "otro", payment_intent_id: "pi_1" } }), null);
    assert.equal(await handlePaymentIssue({ data: { type: "capture_failed" } }), null);
    assert.equal(await handlePaymentIssue(null), null);
  });
});

describe("Fila local del pago", () => {
  it("no pierde el pago si la cuenta del pasajero no está registrada", async () => {
    let args;
    stub(prisma.account, "findUnique", async () => null);
    stub(prisma.paymentIntent, "upsert", async (a) => ((args = a), a.create));
    await upsertPaymentIntentRow({
      id: "pi_1",
      amount: 1193,
      currency: "EUR",
      status: "succeeded",
      metadata: { sender_account: "acct_x", id_user: "u1", recipient_user_id: "u2", id_trayecto: "t1", id_reserva: "r1" },
    });
    assert.equal(args.create.sender_account, undefined);
    assert.equal(args.create.payer_user_id, "u1");
    assert.equal(args.create.id_trayecto, "t1");
    // Un evento atrasado no debe cambiar el estado de una fila existente.
    assert.equal("state" in args.update, false);
  });
});
