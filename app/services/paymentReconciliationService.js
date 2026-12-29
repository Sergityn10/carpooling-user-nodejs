import Stripe from "stripe";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import { partiesFromPaymentIntent } from "./paymentIncidentsService.js";
import {
  handlePaymentIntentCanceled,
  handlePaymentIntentSucceeded,
  publishReservaPaymentStatus,
  resolveRejectedCard,
  settleRefundedPayment,
  upsertPaymentIntentRow,
} from "../controllers/webhook.js";

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 35;
// Margen para no competir con un webhook que está en camino.
const GRACE_MS = 10 * 60 * 1000;
const TERMINAL_STATES = ["succeeded", "canceled", "refunded", "superseded"];
const EXPAND = ["latest_charge.balance_transaction"];

/** Estado local que corresponde a un PaymentIntent con latest_charge expandido. */
export function localStateFromStripe(paymentIntent) {
  if (paymentIntent.status === "succeeded" && paymentIntent.latest_charge?.refunded) {
    return "refunded";
  }
  return String(paymentIntent.status);
}

/** Momento del último cambio relevante en Stripe (ms). */
function lastChangeMs(paymentIntent) {
  if (paymentIntent.status === "canceled" && paymentIntent.canceled_at) {
    return paymentIntent.canceled_at * 1000;
  }
  const charge = paymentIntent.latest_charge;
  // En capturas diferidas, balance_transaction se crea al cobrar, no al retener.
  const seconds =
    charge?.balance_transaction?.created ?? charge?.created ?? paymentIntent.created;
  return Number(seconds ?? 0) * 1000;
}

async function needsReplay(paymentIntent, local, target) {
  if (!local || local.state !== target) return true;
  // Estado correcto pero sin apunte: se perdió el webhook tras capturar.
  if (target !== "succeeded" || !local.id_reserva) return false;
  const entries = await prisma.walletTransaction.count({
    where: {
      stripe_payment_intent_id: paymentIntent.id,
      type: "reservation_payment",
    },
  });
  return entries === 0;
}

/**
 * Lleva un pago local al estado real de Stripe, repitiendo el mismo tratamiento
 * que habría hecho el webhook perdido.
 *
 * @param {object} paymentIntent con latest_charge.balance_transaction expandido.
 * @returns {Promise<{ changed: boolean, from: string|null, to: string }>}
 */
export async function applyStripeState(paymentIntent, { force = false } = {}) {
  const local = await prisma.paymentIntent.findUnique({
    where: { stripe_payment_id: paymentIntent.id },
  });
  const target = localStateFromStripe(paymentIntent);
  const from = local?.state ?? null;
  const unchanged = { changed: false, from, to: target };

  const parties = partiesFromPaymentIntent(paymentIntent);
  if (!local) {
    await upsertPaymentIntentRow(paymentIntent);
  } else if (
    Object.entries(parties).some(([key, value]) => value && !local[key])
  ) {
    await prisma.paymentIntent.update({
      where: { stripe_payment_id: paymentIntent.id },
      data: parties,
    });
  }

  if (!force && !(await needsReplay(paymentIntent, local, target))) return unchanged;

  switch (target) {
    case "refunded":
      await settleRefundedPayment(paymentIntent);
      break;
    case "succeeded":
      await handlePaymentIntentSucceeded({ object: paymentIntent });
      break;
    case "canceled":
      await handlePaymentIntentCanceled({ object: paymentIntent });
      break;
    default:
      await prisma.paymentIntent.update({
        where: { stripe_payment_id: paymentIntent.id },
        data: { state: target },
      });
      if (target === "requires_capture") {
        await resolveRejectedCard(paymentIntent.id);
        await publishReservaPaymentStatus(paymentIntent);
      }
  }
  return { changed: from !== target, from, to: target };
}

export async function retrieveForSync(paymentIntentId) {
  return stripe.paymentIntents.retrieve(paymentIntentId, { expand: EXPAND });
}

/** Sincroniza un pago concreto y vuelve a avisar a trayectos de su estado. */
export async function syncPaymentIntent(paymentIntentId) {
  const paymentIntent = await retrieveForSync(paymentIntentId);
  const result = await applyStripeState(paymentIntent, { force: true });
  return { ...result, paymentIntent };
}

const isReservaPayment = (paymentIntent) =>
  Boolean(paymentIntent.metadata?.id_reserva);

/**
 * Compara los pagos de reservas con Stripe y corrige las diferencias. Solo lee
 * en Stripe: nunca cobra, cancela ni reembolsa.
 */
export async function runReconciliationOnce({ now = Date.now() } = {}) {
  const results = { reviewed: 0, corrected: 0, errors: 0 };
  const seen = new Set();

  const review = async (paymentIntent) => {
    seen.add(paymentIntent.id);
    if (now - lastChangeMs(paymentIntent) < GRACE_MS) return;
    results.reviewed++;
    try {
      const { changed, from, to } = await applyStripeState(paymentIntent);
      if (changed) {
        results.corrected++;
        console.warn(
          `[paymentReconciliation] ${paymentIntent.id}: ${from ?? "sin registro"} -> ${to}`,
        );
      }
    } catch (error) {
      results.errors++;
      console.error(
        `[paymentReconciliation] Error en ${paymentIntent.id}:`,
        error?.message ?? error,
      );
    }
  };

  // 1. Pagos recientes según Stripe (incluye los que nunca llegaron a la BD).
  for await (const paymentIntent of stripe.paymentIntents.list({
    created: { gte: Math.floor((now - LOOKBACK_DAYS * DAY_MS) / 1000) },
    limit: 100,
    expand: ["data.latest_charge.balance_transaction"],
  })) {
    if (isReservaPayment(paymentIntent)) await review(paymentIntent);
  }

  // 2. Pagos locales más antiguos que siguen sin un estado final.
  const stale = await prisma.paymentIntent.findMany({
    where: {
      stripe_payment_id: { startsWith: "pi_" },
      state: { notIn: TERMINAL_STATES },
    },
    select: { stripe_payment_id: true },
  });
  for (const { stripe_payment_id: id } of stale) {
    if (seen.has(id)) continue;
    try {
      await review(await retrieveForSync(id));
    } catch (error) {
      results.errors++;
      console.error(
        `[paymentReconciliation] Error leyendo ${id}:`,
        error?.message ?? error,
      );
    }
  }
  return results;
}

let timerId = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    const results = await runReconciliationOnce();
    console.log("[paymentReconciliation] Pasada finalizada:", results);
  } catch (error) {
    console.error("[paymentReconciliation] Error:", error?.message ?? error);
  } finally {
    running = false;
  }
}

export function startReconciliationJob({
  intervalMs = parseInt(process.env.PAYMENT_RECONCILE_INTERVAL_MS ?? "1800000", 10),
} = {}) {
  if (process.env.PAYMENT_RECONCILE_ENABLED === "false" || timerId) return;
  setTimeout(tick, 20000).unref?.();
  timerId = setInterval(tick, intervalMs);
  timerId.unref?.();
}

export const paymentReconciliationService = {
  startReconciliationJob,
  runReconciliationOnce,
  syncPaymentIntent,
};
