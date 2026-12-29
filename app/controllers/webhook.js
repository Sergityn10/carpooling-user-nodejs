import prisma from "../lib/prisma.js";
import Stripe from "stripe";
import { eventBus } from "../services/eventBus.js";
import { sseManager } from "../services/sseManager.js";
import { notificationsService } from "../services/notificationsService.js";
import { cacheService } from "../services/cacheService.js";
import { INCIDENT_TYPES } from "../constants/payments.js";
import {
  openIncidentSafely,
  partiesFromPaymentIntent,
  reopenExpiredRecovery,
  resolveIncidents,
  resolveRecovery,
} from "../services/paymentIncidentsService.js";
import {
  lockPaymentIntent,
  reversePaymentInWallet,
} from "../services/paymentLedgerService.js";
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const STRIPE_PERCENT = parseFloat(process.env.STRIPE_FEE_PERCENT ?? "0.015");
const STRIPE_FIXED_FEE_CENTS = parseInt(
  process.env.STRIPE_FEE_FIXED_CENTS ?? "25",
  10,
);
const PLATFORM_MARGIN_PERCENT = parseFloat(
  process.env.PLATFORM_MARGIN_PERCENT ?? "0.15",
);
export const status = {
  1: "pending",
  2: "succeeded",
  3: "failed",
  4: "canceled",
  5: "abandoned",
  6: "updated",
  7: "expired",
  8: "completed",
};

function isLikelyStripeWebhookRequest(req) {
  return (
    Buffer.isBuffer(req.body) ||
    typeof req.headers?.["stripe-signature"] === "string" ||
    typeof req.headers?.["Stripe-Signature"] === "string"
  );
}

function getStripeSignatureHeader(req) {
  return (
    req.headers?.["stripe-signature"] ||
    req.headers?.["Stripe-Signature"] ||
    null
  );
}

function parseStripeEventFromRequest(req) {
  const webhookSecret =
    process.env.STRIPE_WEBHOOK_SECRET ||
    process.env.STRIPE_WEBHOOK_SECRET_KEY ||
    null;
  const signature = getStripeSignatureHeader(req);

  if (!Buffer.isBuffer(req.body)) {
    // fallback: if body was already parsed as JSON (e.g. non-stripe sources)
    return { event: req.body, verified: false };
  }

  if (!webhookSecret || !signature) {
    // En producción nunca se aceptan eventos sin firma: cualquiera podría
    // enviar un payment_intent.canceled falso y anular reservas.
    // Si hay secreto configurado, toda petición real de Stripe viene firmada.
    if (process.env.NODE_ENV === "production" || webhookSecret) {
      throw new WebhookSignatureError(
        "Missing Stripe webhook secret or signature",
      );
    }
    // Can't verify, but still parse (useful for local debugging)
    try {
      return {
        event: JSON.parse(req.body.toString("utf8")),
        verified: false,
      };
    } catch (e) {
      throw new Error("Invalid raw webhook payload (missing secret/signature)");
    }
  }

  try {
    const event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      webhookSecret,
    );
    return { event, verified: true };
  } catch (err) {
    throw new WebhookSignatureError(err?.message ?? "Invalid signature");
  }
}

class WebhookSignatureError extends Error {}

async function createEvent(req, res) {
  const { source } = req.params;

  let stripeEvent = null;
  let verified = false;
  let parsedBody = req.body;

  if (source === "stripe" && isLikelyStripeWebhookRequest(req)) {
    let parsed;
    try {
      parsed = parseStripeEventFromRequest(req);
    } catch (err) {
      console.error("[webhook] Rejected Stripe event:", err?.message ?? err);
      return res
        .status(400)
        .send({ status: "Error", message: "Invalid Stripe webhook signature" });
    }
    stripeEvent = parsed.event;
    verified = parsed.verified;
    parsedBody = stripeEvent;
  }

  const requireSignature =
    process.env.NODE_ENV === "production" ||
    Boolean(
      process.env.STRIPE_WEBHOOK_SECRET ||
        process.env.STRIPE_WEBHOOK_SECRET_KEY,
    );
  if (source === "stripe" && requireSignature && !verified) {
    return res
      .status(400)
      .send({ status: "Error", message: "Invalid Stripe webhook signature" });
  }

  const data = JSON.stringify(parsedBody);
  const eventId = parsedBody?.id ?? null;
  const eventType = String(parsedBody?.type ?? "unknown");
  const stripeObj = parsedBody?.data?.object;
  const paymentIntentId =
    (stripeObj?.object === "payment_intent"
      ? stripeObj?.id
      : stripeObj?.object === "checkout.session"
        ? stripeObj?.payment_intent
        : (stripeObj?.payment_intent ?? null)) ?? null;

  try {
    await prisma.event.upsert({
      where: { event_id: eventId },
      create: {
        event_id: eventId,
        event_type: eventType,
        payment_intent_id: paymentIntentId,
        data: data,
        source: source,
        status: status[1],
      },
      update: {
        event_type: eventType,
        payment_intent_id: paymentIntentId ?? undefined,
        data: data,
        source: source,
        status: status[1],
      },
    });

    if (source === "stripe") {
      req.body = parsedBody;
      await handleStripeEvent(req, res);
    }
  } catch (error) {
    console.error("Webhook processing error:", error);
    try {
      await prisma.event.update({
        where: { event_id: eventId },
        data: {
          status: status[3],
          processing_error: error?.message ?? String(error),
        },
      });
    } catch (_e) {}

    if (source === "stripe") {
      return res.status(500).send({
        status: "Error",
        message: "Stripe event received but processing failed",
      });
    }

    return res.status(200).send({
      status: "Success",
      message: "Event received (processing failed)",
    });
  }

  await prisma.event.update({
    where: { event_id: eventId },
    data: { status: status[2] },
  });

  return res
    .status(200)
    .send({ status: "Success", message: "Event created successfully" });
}

async function handleStripeEvent(req, res) {
  const { source } = req.params;
  const jsonData = req.body;
  const data = JSON.stringify(req.body);

  console.log("[webhook] handleStripeEvent called:", {
    type: jsonData?.type,
    id: jsonData?.id,
    source,
  });

  if (
    jsonData.type === "account.created" ||
    jsonData.type === "account.updated"
  ) {
    await handleAccountUpdated(jsonData.data);
  }
  if (jsonData.type === "checkout.session.completed") {
    await handleCheckoutSessionCompleted(jsonData);
  }
  if (jsonData.type === "checkout.session.expired") {
    await handleCheckoutSessionExpired(jsonData.data);
  }
  if (jsonData.type === "checkout.session.updated") {
    await handleCheckoutSessionUpdated(jsonData.data);
  }
  if (jsonData.type === "payment_intent.created") {
    await handlePaymentIntentCreated(jsonData.data);
  }
  if (
    jsonData.type === "payment_intent.updated" ||
    jsonData.type === "payment_intent.amount_capturable_updated"
  ) {
    await handlePaymentIntentUpdated(jsonData.data);
  }
  if (jsonData.type === "payment_intent.succeeded") {
    await handlePaymentIntentSucceeded(jsonData.data);
  }
  if (jsonData.type === "payment_intent.payment_failed") {
    await handlePaymentIntentPaymentFailed(jsonData.data);
  }
  if (jsonData.type === "payment_intent.canceled") {
    await handlePaymentIntentCanceled(jsonData.data);
  }
  if (jsonData.type === "customer.created") {
    await handleCustomerCreated(jsonData.data);
  }
  if (jsonData.type === "customer.updated") {
    await handleCustomerUpdated(jsonData.data);
  }
  if (jsonData.type === "customer.deleted") {
    await handleCustomerDeleted(jsonData.data);
  }
  if (
    jsonData.type === "charge.succeeded" ||
    jsonData.type === "charge.captured"
  ) {
    await handleChargeSucceeded(jsonData.data);
    const charge = jsonData.data?.object;
    const dest =
      charge?.destination ||
      charge?.transfer_data?.destination ||
      charge?.metadata?.destination_account ||
      jsonData.account;
    if (dest) {
      await cacheService.invalidateBalance({ stripeAccountId: dest });
    }
  }
  if (jsonData.type === "charge.refunded") {
    await handleChargeRefunded(jsonData.data);
  }
  if (jsonData.type === "balance.available") {
    const accountId = jsonData.account || jsonData.data?.object?.account;
    if (accountId) {
      await cacheService.invalidateBalance({ stripeAccountId: accountId });
    }
  }
  if (String(jsonData.type ?? "").startsWith("payout.")) {
    await handlePayoutEvent(jsonData);
  }

  console.log("[webhook] handleStripeEvent finished:", jsonData?.type);
}
async function handleCustomerDeleted(jsonData) {}
async function handleChargeSucceeded(jsonData) {}

function mapStripePayoutStatusToLocalStatus(stripeStatus) {
  switch (String(stripeStatus ?? "").toLowerCase()) {
    case "paid":
      return "succeeded";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
    case "pending":
    case "in_transit":
    default:
      return "processing";
  }
}

async function handlePayoutEvent(stripeEvent) {
  const payout = stripeEvent?.data?.object;
  if (!payout) {
    return;
  }

  const targetAccount = payout.destination || stripeEvent?.account || null;
  const stripePayoutId = payout.id ?? null;
  const stripeEventId = stripeEvent.id ?? null;
  const stripeStatus = payout.status ?? null;
  const localStatus = mapStripePayoutStatusToLocalStatus(stripeStatus);
  const failureReason = payout.failure_message ?? payout.failure_code ?? null;

  if (!stripePayoutId) {
    return;
  }

  try {
    await prisma.$transaction(async (tx) => {
      if (stripeEventId) {
        const already = await tx.walletPayout.findUnique({
          where: { stripe_event_id: stripeEventId },
          select: { id: true },
        });
        if (already) {
          return;
        }
      }

      let walletPayout = await tx.walletPayout.findFirst({
        where: { stripe_payout_id: stripePayoutId },
      });

      if (!walletPayout) {
        const walletPayoutIdRaw = payout?.metadata?.wallet_payout_id;
        if (walletPayoutIdRaw) {
          walletPayout = await tx.walletPayout.findUnique({
            where: { id: String(walletPayoutIdRaw) },
          });

          if (walletPayout) {
            await tx.walletPayout.update({
              where: { id: walletPayout.id },
              data: { stripe_payout_id: stripePayoutId },
            });
          }
        }
      }

      if (!walletPayout) {
        return;
      }

      if (walletPayout) {
        await cacheService.invalidateBalance({
          userId: walletPayout.user_id,
          stripeAccountId: targetAccount,
        });
      }

      const prevStatus = String(walletPayout.status ?? "");
      const isFinal =
        prevStatus === "succeeded" ||
        prevStatus === "failed" ||
        prevStatus === "canceled";
      if (isFinal) {
        return;
      }

      await tx.walletPayout.update({
        where: { id: walletPayout.id },
        data: {
          stripe_payout_status: stripeStatus,
          status: localStatus,
          stripe_event_id: stripeEventId ?? undefined,
          failure_reason: failureReason ?? undefined,
        },
      });

      if (localStatus === "succeeded") {
        await tx.walletTransaction.update({
          where: { id: walletPayout.wallet_transaction_id },
          data: { status: "succeeded" },
        });
        return;
      }

      if (localStatus === "failed" || localStatus === "canceled") {
        const txStatus = localStatus === "canceled" ? "canceled" : "failed";
        await tx.walletTransaction.update({
          where: { id: walletPayout.wallet_transaction_id },
          data: { status: txStatus },
        });

        const amount = Number(walletPayout.amount ?? 0);
        const account = await tx.walletAccount.findUnique({
          where: { id: walletPayout.wallet_account_id },
          select: { id: true, balance: true },
        });

        if (account && Number.isFinite(amount) && amount > 0) {
          const balanceBefore = Number(account.balance ?? 0);
          const updated = await tx.walletAccount.update({
            where: { id: account.id },
            data: { balance: { increment: amount } },
            select: { balance: true },
          });
          const balanceAfter = Number(
            updated.balance ?? balanceBefore + amount,
          );

          if (stripeEventId) {
            const existing = await tx.walletTransaction.findUnique({
              where: { stripe_event_id: stripeEventId },
              select: { id: true },
            });
            if (!existing) {
              await tx.walletTransaction.create({
                data: {
                  wallet_account_id: walletPayout.wallet_account_id,
                  user_id: walletPayout.user_id,
                  currency: walletPayout.currency,
                  type: "credit",
                  amount: amount,
                  status: "succeeded",
                  balance_before: balanceBefore,
                  balance_after: balanceAfter,
                  description: "Payout reversed",
                  stripe_event_id: stripeEventId,
                  stripe_payment_status: stripeStatus,
                },
              });
            }
          }
        }
        return;
      }

      await tx.walletTransaction.update({
        where: { id: walletPayout.wallet_transaction_id },
        data: { status: "pending" },
      });
    });
  } catch (error) {
    throw error;
  }
}
/**
 * sender_account es clave foránea de accounts: si la cuenta no está registrada
 * aquí, se omite en lugar de perder el pago entero.
 */
async function knownAccount(stripeAccountId) {
  if (!stripeAccountId) return undefined;
  const account = await prisma.account.findUnique({
    where: { stripe_account_id: String(stripeAccountId) },
    select: { stripe_account_id: true },
  });
  return account?.stripe_account_id;
}

/**
 * Crea o completa la fila local de un PaymentIntent. No toca `state` si ya
 * existe: un evento atrasado haría retroceder el pago.
 */
export async function upsertPaymentIntentRow(paymentIntent) {
  const metadata = paymentIntent.metadata ?? {};
  const destination =
    paymentIntent.transfer_data?.destination?.id ??
    paymentIntent.transfer_data?.destination ??
    (metadata.destination_account || null);
  const optional = {
    description: paymentIntent.description || undefined,
    destination_account: destination || undefined,
    sender_account: await knownAccount(metadata.sender_account),
    client_secret: paymentIntent.client_secret || undefined,
    id_reserva: metadata.id_reserva || undefined,
    ...partiesFromPaymentIntent(paymentIntent),
  };
  // La columna amount es Int y el resto del código guarda céntimos.
  const amount = Math.round(Number(paymentIntent.amount ?? 0));
  const currency = String(paymentIntent.currency ?? "eur").toLowerCase();

  return prisma.paymentIntent.upsert({
    where: { stripe_payment_id: paymentIntent.id },
    create: {
      stripe_payment_id: paymentIntent.id,
      amount,
      currency,
      state: String(paymentIntent.status ?? "pending"),
      ...optional,
    },
    update: { amount, currency, ...optional },
  });
}

/** Estado de cobro que entiende trayectos, o null si aún no hay dinero. */
export function reservaPaymentStatus(stripeStatus) {
  if (stripeStatus === "requires_capture") return "authorized";
  if (stripeStatus === "succeeded") return "captured";
  return null;
}

/** Avisa a trayectos de que el pasajero ya ha pagado (retenido o cobrado). */
export async function publishReservaPaymentStatus(paymentIntent) {
  const idReserva = paymentIntent.metadata?.id_reserva;
  const paymentStatus = reservaPaymentStatus(paymentIntent.status);
  if (!idReserva || !paymentStatus) return;
  await eventBus.paymentIntentCreated(
    paymentIntent.id,
    null,
    null,
    "checkout_completed",
    idReserva,
    "completed",
    paymentStatus,
  );
}

async function handlePaymentIntentCreated(jsonData) {
  const paymentIntent = jsonData.object;
  console.log("[webhook] payment_intent.created received:", {
    id: paymentIntent?.id,
    status: paymentIntent?.status,
    amount: paymentIntent?.amount,
    currency: paymentIntent?.currency,
    metadata: paymentIntent?.metadata,
  });

  const stripePaymentIntentId = paymentIntent?.id ?? null;
  if (!stripePaymentIntentId) {
    console.log(
      "[webhook] payment_intent.created: no stripePaymentIntentId, aborting",
    );
    return;
  }

  // La columna amount es Int y el resto del código guarda céntimos.
  const amount = Math.round(Number(paymentIntent?.amount ?? 0));
  const amountEuros = amount / 100; // el evento a trayectos sigue en euros
  const currency = String(paymentIntent?.currency ?? "eur").toLowerCase();
  const state = String(paymentIntent?.status ?? "pending");
  const id_reserva = paymentIntent?.metadata?.id_reserva ?? null;

  if (id_reserva) {
    const mappedStatus = state === "succeeded" ? "completed" : "pending";
    console.log(
      "[webhook] payment_intent.created: publishing event for reserva",
      {
        stripePaymentIntentId,
        amount,
        currency,
        state,
        id_reserva,
        mappedStatus,
      },
    );
    await eventBus.paymentIntentCreated(
      stripePaymentIntentId,
      amountEuros,
      currency,
      state,
      id_reserva,
      mappedStatus,
    );
    console.log(
      "[webhook] payment_intent.created: event published successfully",
    );
  } else {
    console.log(
      "[webhook] payment_intent.created: no id_reserva in metadata, publishing without reserva",
    );
    await eventBus.paymentIntentCreated(
      stripePaymentIntentId,
      amountEuros,
      currency,
      state,
      id_reserva,
    );
  }

  await upsertPaymentIntentRow(paymentIntent);
}

/** El pasajero reintentó y esta vez el dinero quedó retenido. */
export async function resolveRejectedCard(paymentIntentId) {
  await prisma.paymentIntent.updateMany({
    where: { stripe_payment_id: paymentIntentId, state: "requires_capture" },
    data: { failure_reason: null },
  });
  await resolveIncidents({
    paymentIntentId,
    types: [INCIDENT_TYPES.PAYMENT_FAILED],
    note: "El pasajero pagó en un segundo intento",
  });
}

async function handlePaymentIntentUpdated(jsonData) {
  const paymentIntent = jsonData.object;

  await prisma.paymentIntent.updateMany({
    where: {
      stripe_payment_id: paymentIntent.id,
      // Un evento atrasado no hace retroceder un pago ya terminado.
      state: { notIn: ["succeeded", "canceled", "refunded"] },
    },
    data: { state: String(paymentIntent.status) },
  });
  if (paymentIntent.status === "requires_capture") {
    await resolveRejectedCard(paymentIntent.id);
  }

  await prisma.walletRecharge.updateMany({
    where: { stripe_payment_intent_id: paymentIntent.id },
    data: { stripe_payment_status: paymentIntent.status },
  });

  await prisma.walletTransaction.updateMany({
    where: { stripe_payment_intent_id: paymentIntent.id },
    data: { stripe_payment_status: paymentIntent.status },
  });
}
export async function handlePaymentIntentSucceeded(jsonData) {
  const paymentIntent = jsonData.object;
  console.log("[webhook] payment_intent.succeeded received:", {
    payment_intent_id: paymentIntent?.id,
    status: paymentIntent?.status,
    amount_received: paymentIntent?.amount_received,
    amount: paymentIntent?.amount,
    currency: paymentIntent?.currency,
    metadata: paymentIntent?.metadata,
  });

  const row = await upsertPaymentIntentRow(paymentIntent);
  if (row.state === "refunded") {
    console.log("[webhook] payment_intent.succeeded atrasado: ya reembolsado");
    return;
  }
  await prisma.paymentIntent.update({
    where: { stripe_payment_id: paymentIntent.id },
    data: { state: String(paymentIntent.status), failure_reason: null },
  });
  await resolveIncidents({
    paymentIntentId: paymentIntent.id,
    types: [INCIDENT_TYPES.CAPTURE_FAILED, INCIDENT_TYPES.PAYMENT_FAILED],
    note: "Cobrado en Stripe",
  });
  await resolveRecovery({
    incidentId: paymentIntent.metadata?.recovery_incident_id,
    recoveryPaymentIntentId: paymentIntent.id,
  });

  let id_reserva = paymentIntent?.metadata?.id_reserva;
  if (!id_reserva) {
    console.log("[webhook] id_reserva not in metadata, querying DB...");
    const paymentIntentRow = await prisma.paymentIntent.findUnique({
      where: { stripe_payment_id: paymentIntent.id },
      select: { id_reserva: true },
    });
    id_reserva = paymentIntentRow?.id_reserva;
    console.log("[webhook] id_reserva from DB:", id_reserva);
  }
  const stripePaymentIntentId = paymentIntent?.id ?? null;
  const isEscrow = paymentIntent?.metadata?.escrow === "true";
  const currency = String(paymentIntent?.currency ?? "eur").toLowerCase();
  const grossAmountCents = Number(
    paymentIntent?.amount_received ?? paymentIntent?.amount ?? 0,
  );

  if (
    !stripePaymentIntentId ||
    !Number.isFinite(grossAmountCents) ||
    grossAmountCents <= 0
  ) {
    return;
  }

  const paymentIntentRow = await prisma.paymentIntent.findUnique({
    where: { stripe_payment_id: stripePaymentIntentId },
    select: {
      sender_account: true,
      destination_account: true,
      description: true,
    },
  });
  const senderAccount = paymentIntentRow?.sender_account ?? null;
  const destinationAccount =
    paymentIntentRow?.destination_account ??
    paymentIntent?.transfer_data?.destination ??
    paymentIntent?.metadata?.destination_account ??
    null;
  const paymentDescription = String(paymentIntentRow?.description ?? "");

  // Resolver al pasajero (payerUser) sin requerir obligatoriamente sender_account
  let payerUserId =
    paymentIntent?.metadata?.id_user ??
    paymentIntent?.metadata?.userId ??
    null;

  if (!payerUserId && paymentIntent?.customer) {
    const customerUser = await prisma.user.findFirst({
      where: { stripe_customer_account: String(paymentIntent.customer) },
      select: { id: true },
    });
    payerUserId = customerUser?.id ?? null;
  }

  if (!payerUserId && senderAccount) {
    const payerUser = await prisma.user.findFirst({
      where: { stripe_account: senderAccount },
      select: { id: true },
    });
    payerUserId = payerUser?.id ?? null;
  }

  // Resolver al conductor (receiverUser)
  let receiverUserId =
    paymentIntent?.metadata?.recipient_user_id ?? null;

  if (!receiverUserId && destinationAccount) {
    const receiverUser = await prisma.user.findFirst({
      where: { stripe_account: destinationAccount },
      select: { id: true },
    });
    receiverUserId = receiverUser?.id ?? null;
  }

  let platformUserId =
    process.env.PLATFORM_USER_ID ?? process.env.COMMISSION_USER_ID ?? null;

  if (!platformUserId) {
    const adminUser = await prisma.user.findFirst({
      where: { role_id: 2 },
      select: { id: true },
    });
    platformUserId = adminUser?.id ?? null;
  }

  console.log("[webhook] Resolved users for paymentIntent succeeded:", {
    payerUserId,
    receiverUserId,
    platformUserId,
  });

  if (receiverUserId || destinationAccount) {
    await cacheService.invalidateBalance({
      userId: receiverUserId,
      stripeAccountId: destinationAccount,
    });
  }

  if (!payerUserId || !receiverUserId) {
    console.error("[webhook] Cannot resolve payerUserId or receiverUserId:", {
      payerUserId,
      receiverUserId,
      destinationAccount,
    });
    return;
  }

  const driverPriceCents = paymentIntent?.metadata?.driver_price_cents
    ? parseInt(paymentIntent.metadata.driver_price_cents, 10)
    : null;
  const applicationFeeCents = paymentIntent?.metadata?.application_fee_cents
    ? parseInt(paymentIntent.metadata.application_fee_cents, 10)
    : null;
  const platformFeeCents = paymentIntent?.metadata?.platform_fee_cents
    ? parseInt(paymentIntent.metadata.platform_fee_cents, 10)
    : null;
  const stripeFeeCents = paymentIntent?.metadata?.stripe_fee_cents
    ? parseInt(paymentIntent.metadata.stripe_fee_cents, 10)
    : null;

  let commissionAmountCents;
  let netAmountCents;

  if (driverPriceCents !== null && platformFeeCents !== null) {
    commissionAmountCents = platformFeeCents;
    netAmountCents = driverPriceCents;
  } else {
    const netPriceCents = paymentIntent?.metadata?.net_price_cents
      ? parseInt(paymentIntent.metadata.net_price_cents, 10)
      : Math.round(grossAmountCents / (1 + PLATFORM_MARGIN_PERCENT));
    const driverPrice = Math.round(
      netPriceCents / (1 + PLATFORM_MARGIN_PERCENT),
    );
    const calculatedStripeFeeCents =
      Math.round(grossAmountCents * STRIPE_PERCENT) + STRIPE_FIXED_FEE_CENTS;
    commissionAmountCents =
      grossAmountCents - driverPrice - calculatedStripeFeeCents;
    netAmountCents = driverPrice;
  }

  if (netAmountCents < 0) {
    console.error("[webhook] Invalid commission calculation:", {
      grossAmountCents,
      netAmountCents,
      commissionAmountCents,
    });
    throw new Error("Invalid commission calculation (net < 0)");
  }

  try {
    if (id_reserva) {
      console.log("[webhook] Emitting payment_intent.captured for reserva", {
        id_reserva,
        stripePaymentIntentId,
        grossAmountCents,
        currency,
        payerUserId,
        receiverUserId,
        netAmountCents,
        commissionAmountCents,
      });
      await eventBus.paymentIntentCaptured(
        stripePaymentIntentId,
        id_reserva,
        grossAmountCents,
        currency,
        payerUserId,
        receiverUserId,
        netAmountCents,
        commissionAmountCents,
      );
      console.log(
        "[webhook] Event payment_intent.captured emitted successfully for reserva",
        id_reserva,
      );
    } else {
      console.log(
        "[webhook] No id_reserva, skipping payment_intent.captured event",
      );
    }

    let firstTime = false;
    await prisma.$transaction(async (tx) => {
      firstTime = false;
      await lockPaymentIntent(tx, stripePaymentIntentId);

      const ensureWalletAccount = async (userId) => {
        await tx.walletAccount.upsert({
          where: { user_id_currency: { user_id: userId, currency } },
          create: { user_id: userId, currency, balance: 0 },
          update: {},
        });

        const acc = await tx.walletAccount.findUnique({
          where: { user_id_currency: { user_id: userId, currency } },
          select: { id: true, balance: true, status: true },
        });

        if (!acc) {
          throw new Error("Wallet account not found");
        }

        if (String(acc.status ?? "active") === "blocked") {
          throw new Error("Wallet blocked");
        }

        return {
          id: acc.id,
          balance: Number(acc.balance ?? 0),
        };
      };

      const applyWalletTx = async ({ userId, type, amount, description }) => {
        const already = await tx.walletTransaction.findFirst({
          where: {
            stripe_payment_intent_id: stripePaymentIntentId,
            id_reserva,
            type,
          },
          select: { id: true },
        });
        if (already) {
          return;
        }
        firstTime = true;

        const acc = await ensureWalletAccount(userId);
        const balanceBefore = Number(acc.balance ?? 0);

        const updated = await tx.walletAccount.update({
          where: { id: acc.id },
          data: { balance: { increment: amount } },
          select: { balance: true },
        });

        const balanceAfter = Number(updated.balance ?? balanceBefore + amount);

        await tx.walletTransaction.create({
          data: {
            wallet_account_id: acc.id,
            user_id: userId,
            currency,
            id_reserva,
            type,
            amount,
            balance_before: balanceBefore,
            balance_after: balanceAfter,
            description,
            stripe_payment_intent_id: stripePaymentIntentId,
          },
        });
      };

      const baseDesc = paymentDescription
        ? `Reserva: ${paymentDescription}`
        : "Reserva";

      await applyWalletTx({
        userId: payerUserId,
        type: "reservation_payment",
        amount: -grossAmountCents,
        description: `${baseDesc} (pago)`,
      });

      // En custodia el dinero se queda en la plataforma hasta que acaba el
      // viaje: el ingreso del conductor y la comisión se apuntan al liberar
      // (reservaPaymentService.releaseEscrowPayment).
      if (!isEscrow) {
        await applyWalletTx({
          userId: receiverUserId,
          type: "reservation_revenue",
          amount: netAmountCents,
          description: `${baseDesc} (ingreso)`,
        });

        await applyWalletTx({
          userId: platformUserId,
          type: "commision",
          amount: commissionAmountCents,
          description: `${baseDesc} (comisión ${PLATFORM_MARGIN_PERCENT * 100}%)`,
        });
      }
    });

    // Notificación en tiempo real vía SSE a los clientes conectados
    try {
      sseManager.sendToUser(payerUserId, "movement.created", {
        type: "reservation_payment",
        role: "passenger",
        amount_cents: -grossAmountCents,
        amount_eur: (-grossAmountCents / 100).toFixed(2),
        currency,
        id_reserva,
        status: "succeeded",
        timestamp: new Date().toISOString(),
      });

      if (!isEscrow) sseManager.sendToUser(receiverUserId, "movement.created", {
        type: "reservation_revenue",
        role: "driver",
        amount_cents: netAmountCents,
        amount_eur: (netAmountCents / 100).toFixed(2),
        currency,
        id_reserva,
        status: "succeeded",
        timestamp: new Date().toISOString(),
      });

      sseManager.sendToUser(payerUserId, "balance.updated", {
        currency,
        timestamp: new Date().toISOString(),
      });

      sseManager.sendToUser(receiverUserId, "balance.updated", {
        currency,
        timestamp: new Date().toISOString(),
      });
    } catch (sseErr) {
      console.error("[webhook] Error enviando actualización SSE:", sseErr?.message ?? sseErr);
    }

    // Notificación push para dispositivos con app cerrada / segundo plano. Solo la
    // primera vez: Stripe reenvía eventos y la conciliación los repite.
    try {
      if (firstTime) {
        if (!isEscrow) notificationsService.sendPushToUser({
          userId: receiverUserId,
          title: "¡Ingreso recibido!",
          body: `Has recibido ${(netAmountCents / 100).toFixed(2)}€ por tu trayecto.`,
        }).catch(() => {});
        notificationsService.sendPushToUser({
          userId: payerUserId,
          title: "Pago confirmado",
          body: `Pago de ${(grossAmountCents / 100).toFixed(2)}€ confirmado para tu reserva.`,
        }).catch(() => {});
      }
    } catch (_) {}

    console.log("[webhook] Emitting payment_intent.succeeded for reserva", {
      id_reserva,
      stripePaymentIntentId,
      grossAmountCents: grossAmountCents / 100,
      currency,
      payerUserId,
      receiverUserId,
    });
    await eventBus.paymentIntentSucceeded(
      stripePaymentIntentId,
      grossAmountCents / 100,
      currency,
      payerUserId,
      receiverUserId,
      id_reserva,
    );
    console.log(
      "[webhook] Event payment_intent.succeeded emitted successfully for reserva",
      id_reserva,
    );
  } catch (error) {
    console.error(
      "[webhook] Error in payment success flow for reserva",
      id_reserva,
      ":",
      error?.message ?? error,
    );
    throw error;
  }
}

/**
 * Tarjeta rechazada. No cancela la reserva: el pasajero puede reintentar en la
 * misma sesión. Si no paga, la cancelará la caducidad del checkout.
 */
async function handlePaymentIntentPaymentFailed(jsonData) {
  const paymentIntent = jsonData.object;
  const reason =
    paymentIntent.last_payment_error?.message ??
    paymentIntent.last_payment_error?.code ??
    "Pago rechazado";

  await upsertPaymentIntentRow(paymentIntent);
  const { count } = await prisma.paymentIntent.updateMany({
    where: {
      stripe_payment_id: paymentIntent.id,
      // Un rechazo atrasado no hace retroceder un pago que ya salió adelante.
      state: { notIn: ADVANCED_PI_STATES },
    },
    data: {
      state: String(paymentIntent.status),
      failure_reason: String(reason).slice(0, 500),
    },
  });
  // En un recobro la deuda ya tiene su propia incidencia abierta.
  if (
    count > 0 &&
    paymentIntent.metadata?.id_reserva &&
    !paymentIntent.metadata?.recovery_incident_id
  ) {
    await openIncidentSafely({
      paymentIntentId: paymentIntent.id,
      type: INCIDENT_TYPES.PAYMENT_FAILED,
      error: reason,
    });
  }
}

export async function handlePaymentIntentCanceled(jsonData) {
  const paymentIntent = jsonData.object;

  const row = await upsertPaymentIntentRow(paymentIntent);
  await prisma.paymentIntent.update({
    where: { stripe_payment_id: paymentIntent.id },
    data: {
      state: String(paymentIntent.status),
      failure_reason:
        paymentIntent.cancellation_reason ?? row.failure_reason ?? undefined,
    },
  });

  // Ya no hay dinero que cobrar ni devolver. Si el viaje se hizo, trayectos
  // avisa y se abre authorization_expired.
  await resolveIncidents({
    paymentIntentId: paymentIntent.id,
    types: [
      INCIDENT_TYPES.PAYMENT_FAILED,
      INCIDENT_TYPES.CAPTURE_FAILED,
      INCIDENT_TYPES.CHARGED_RESERVATION_CANCELED,
      INCIDENT_TYPES.DUPLICATE_PAYMENT,
    ],
    note: "El pago se canceló sin llegar a cobrarse",
  });

  const id_reserva = paymentIntent?.metadata?.id_reserva || row.id_reserva;
  await eventBus.paymentIntentCanceled(
    paymentIntent.id,
    id_reserva,
    id_reserva ? "canceled" : undefined,
  );
}

async function handleChargeRefunded(jsonData) {
  const charge = jsonData?.object;
  // Los reembolsos parciales no cambian el estado de la reserva.
  if (!charge?.refunded || !charge.payment_intent) return;
  // Al anular una retención, Stripe también marca el cargo como reembolsado.
  if (!charge.captured) return;
  const paymentIntentId = charge.payment_intent?.id ?? charge.payment_intent;
  await settleRefundedPayment(
    await stripe.paymentIntents.retrieve(paymentIntentId),
  );
}

/** Refleja un reembolso total en la BD, el monedero y trayectos. Idempotente. */
export async function settleRefundedPayment(paymentIntent) {
  const row = await upsertPaymentIntentRow(paymentIntent);
  await prisma.paymentIntent.update({
    where: { stripe_payment_id: paymentIntent.id },
    data: { state: "refunded" },
  });
  await reversePaymentInWallet(paymentIntent.id);
  await resolveIncidents({
    paymentIntentId: paymentIntent.id,
    types: [
      INCIDENT_TYPES.CHARGED_RESERVATION_CANCELED,
      INCIDENT_TYPES.DUPLICATE_PAYMENT,
      INCIDENT_TYPES.DRIVER_TRANSFER_FAILED,
      INCIDENT_TYPES.CAPTURE_FAILED,
    ],
    note: "Reembolsado al pasajero",
  });
  await cacheService.invalidateBalance({
    userId: row.recipient_user_id,
    stripeAccountId: row.destination_account,
  });
  if (row.id_reserva) {
    await eventBus.paymentIntentCanceled(
      paymentIntent.id,
      row.id_reserva,
      "refunded",
    );
  }
}

async function handleCustomerUpdated(jsonData) {
  const customer = jsonData.object;
  const userId =
    customer?.metadata?.userId ??
    customer?.metadata?.user_id ??
    customer?.metadata?.id_user ??
    null;
  if (!userId) {
    return;
  }
  try {
    await prisma.user.update({
      where: { id: String(userId) },
      data: { stripe_customer_account: customer.id },
    });
  } catch (_e) {
    return;
  }
}
async function handleCustomerCreated(jsonData) {
  const customer = jsonData.object;
  const userId =
    customer?.metadata?.userId ??
    customer?.metadata?.user_id ??
    customer?.metadata?.id_user ??
    null;
  if (!userId) {
    return;
  }
  try {
    await prisma.user.update({
      where: { id: String(userId) },
      data: { stripe_customer_account: customer.id },
    });
  } catch (_e) {
    return;
  }
}
async function handleCheckoutSessionUpdated(jsonData) {}
async function handleCheckoutSessionCompleted(stripeEvent) {
  const sessionFromEvent = stripeEvent?.data?.object;
  if (!sessionFromEvent) {
    console.log("[webhook] checkout.session.completed: no session in event");
    return;
  }

  console.log("[webhook] checkout.session.completed received:", {
    id: sessionFromEvent?.id,
    status: sessionFromEvent?.status,
    payment_status: sessionFromEvent?.payment_status,
    metadata: sessionFromEvent?.metadata,
  });

  let checkout_session = sessionFromEvent;
  try {
    checkout_session = await stripe.checkout.sessions.retrieve(
      sessionFromEvent.id,
      {
        expand: ["payment_intent"],
      },
    );
  } catch (_) {}

  const type =
    checkout_session?.metadata?.type ?? checkout_session?.metadata?.typo;
  const paymentIntentId =
    typeof checkout_session?.payment_intent === "string"
      ? checkout_session.payment_intent
      : (checkout_session?.payment_intent?.id ?? null);

  console.log("[webhook] checkout.session.completed processed:", {
    type,
    paymentIntentId,
    payment_intent: checkout_session?.payment_intent,
    metadata: checkout_session?.metadata,
  });

  if (type === "recharge") {
    return;
  }

  if (type === "reserva") {
    const id_reserva = checkout_session?.metadata?.id_reserva;
    console.log("[webhook] checkout.session.completed: reserva type", {
      id_reserva,
      paymentIntentId,
    });
    if (id_reserva) {
      console.log(
        "[webhook] checkout.session.completed: publishing paymentIntentCreated event",
      );
      const stripeStatus = checkout_session?.payment_intent?.status ?? null;
      // Con métodos asíncronos el checkout termina antes que el pago: la reserva
      // se confirma cuando el dinero está retenido o cobrado.
      if (!stripeStatus || reservaPaymentStatus(stripeStatus)) {
        await eventBus.paymentIntentCreated(
          paymentIntentId,
          null,
          null,
          "checkout_completed",
          id_reserva,
          "completed",
          reservaPaymentStatus(stripeStatus) ?? undefined,
        );
      }
      console.log(
        "[webhook] checkout.session.completed: event published successfully",
      );
    } else {
      console.log(
        "[webhook] checkout.session.completed: no id_reserva in metadata, skipping event",
      );
    }

    if (paymentIntentId) {
      await syncReservaPaymentIntentRow(checkout_session, paymentIntentId);
    }
    return;
  }

  console.log(
    "[webhook] checkout.session.completed: type is not reserva or recharge, type =",
    type,
  );
}

// Estados que no deben retroceder si llega tarde un webhook antiguo.
const ADVANCED_PI_STATES = [
  "requires_capture",
  "checkout_completed",
  "succeeded",
  "canceled",
  "refunded",
];

/**
 * Garantiza que existe la fila local del PaymentIntent real de una reserva.
 *
 * Desde la API 2022-08-01 el Checkout no crea el PaymentIntent hasta que el
 * cliente paga, así que al crear la sesión se guarda una fila provisional con
 * el id de la sesión (cs_...). Aquí se sustituye por el pi_... real, que es el
 * que usan la captura al finalizar el trayecto y la auto-captura.
 */
async function syncReservaPaymentIntentRow(checkoutSession, paymentIntentId) {
  const sessionId = checkoutSession?.id ?? null;
  const metadata = checkoutSession?.metadata ?? {};

  if (sessionId) {
    const placeholders = await prisma.paymentIntent.findMany({
      where: {
        checkout_session_id: sessionId,
        stripe_payment_id: { not: paymentIntentId },
      },
      select: { stripe_payment_id: true },
    });
    for (const row of placeholders) {
      try {
        await prisma.paymentIntent.delete({
          where: { stripe_payment_id: row.stripe_payment_id },
        });
      } catch (_) {
        await prisma.paymentIntent.update({
          where: { stripe_payment_id: row.stripe_payment_id },
          data: { checkout_session_id: null, state: "superseded" },
        });
      }
    }
  }

  const existing = await prisma.paymentIntent.findUnique({
    where: { stripe_payment_id: paymentIntentId },
    select: { state: true },
  });
  // El estado real distingue "retenido" de "cobrado"; checkout_completed solo se
  // usa si Stripe no lo ha devuelto.
  const stripeStatus = checkoutSession?.payment_intent?.status ?? null;
  const newState = stripeStatus ?? "checkout_completed";
  const keepState =
    existing &&
    ADVANCED_PI_STATES.includes(existing.state) &&
    existing.state !== "checkout_completed"
      ? existing.state
      : newState;
  const parties = partiesFromPaymentIntent({ metadata });

  await prisma.paymentIntent.upsert({
    where: { stripe_payment_id: paymentIntentId },
    create: {
      stripe_payment_id: paymentIntentId,
      amount: Math.round(Number(checkoutSession?.amount_total ?? 0)),
      currency: String(checkoutSession?.currency ?? "eur").toLowerCase(),
      destination_account: metadata.destination_account || null,
      sender_account: await knownAccount(metadata.sender_account),
      state: newState,
      checkout_session_id: sessionId,
      id_reserva: metadata.id_reserva ? String(metadata.id_reserva) : null,
      ...parties,
    },
    update: {
      state: keepState,
      ...parties,
      checkout_session_id: sessionId ?? undefined,
      id_reserva: metadata.id_reserva ? String(metadata.id_reserva) : undefined,
    },
  });
}

async function handleCheckoutSessionExpired(jsonData) {
  const session = jsonData?.object;
  const id_reserva = session?.metadata?.id_reserva;
  if (session?.metadata?.type === "reserva_recovery") {
    // Enlace de recobro sin pagar: la reserva no cambia, la deuda sigue abierta.
    await reopenExpiredRecovery(session.id);
    return;
  }
  if (id_reserva) {
    await eventBus.checkoutSessionExpired(id_reserva, session.id);
  }
}
async function handleAccountUpdated(jsonData) {
  const stripeAccount = jsonData?.object;
  if (!stripeAccount?.id) {
    return;
  }

  const stripeAccountId = stripeAccount.id;
  const userIdRaw =
    stripeAccount?.metadata?.userId ??
    stripeAccount?.metadata?.user_id ??
    stripeAccount?.metadata?.id_user ??
    null;
  let userId = userIdRaw ? String(userIdRaw) : null;

  const chargesEnabled = Boolean(stripeAccount.charges_enabled);
  const transfersCapability = String(
    stripeAccount?.capabilities?.transfers ?? "unknown",
  ).toLowerCase();
  const cardPaymentsCapability = String(
    stripeAccount?.capabilities?.card_payments ?? "unknown",
  ).toLowerCase();
  const transfersEnabled = transfersCapability === "active";
  const detailsSubmitted = Boolean(stripeAccount.details_submitted);

  console.log("[handleAccountUpdated]", {
    stripeAccountId,
    userId,
    charges_enabled: chargesEnabled,
    capabilities: {
      transfers: transfersCapability,
      card_payments: cardPaymentsCapability,
    },
    transfers_enabled: transfersEnabled,
    details_submitted: detailsSubmitted,
  });

  const onboardingComplete = detailsSubmitted;

  try {
    await prisma.$transaction(async (tx) => {
      if (!userId) {
        const userByAccount = await tx.user.findFirst({
          where: { stripe_account: stripeAccountId },
          select: { id: true },
        });
        if (userByAccount) {
          userId = userByAccount.id;
        }
      }

      if (!userId) {
        return;
      }

      const userRow = await tx.user.findUnique({
        where: { id: userId },
        select: { name: true, email: true, stripe_customer_account: true },
      });
      if (!userRow) {
        return;
      }

      let stripeCustomerAccountId = userRow.stripe_customer_account ?? null;

      if (
        !stripeCustomerAccountId &&
        typeof userRow.name === "string" &&
        typeof userRow.email === "string"
      ) {
        const customer_account = await stripe.customers.create({
          name: userRow.name,
          individual_name: userRow.name,
          email: userRow.email,
        });
        stripeCustomerAccountId = customer_account.id;
        await tx.user.update({
          where: { id: userId },
          data: { stripe_customer_account: stripeCustomerAccountId },
        });
      }

      await tx.account.upsert({
        where: { stripe_account_id: stripeAccountId },
        create: {
          stripe_account_id: stripeAccountId,
          user_id: userId,
          charges_enabled: chargesEnabled,
          transfers_enabled: transfersEnabled,
          details_submitted: detailsSubmitted,
        },
        update: {
          user_id: userId,
          charges_enabled: chargesEnabled,
          transfers_enabled: transfersEnabled,
          details_submitted: detailsSubmitted,
        },
      });

      if (onboardingComplete) {
        const currentUser = await tx.user.findUnique({
          where: { id: userId },
          select: { stripe_account: true },
        });
        if (
          currentUser &&
          (!currentUser.stripe_account ||
            currentUser.stripe_account === stripeAccountId)
        ) {
          await tx.user.update({
            where: { id: userId },
            data: { stripe_account: stripeAccountId, onboarding_ended: true },
          });
        } else {
          await tx.user.update({
            where: { id: userId },
            data: { onboarding_ended: true },
          });
        }
      } else {
        await tx.user.updateMany({
          where: { id: userId, onboarding_ended: { not: true } },
          data: { onboarding_ended: false },
        });
      }
    });

    await eventBus.stripeAccountUpdated(
      userId,
      stripeAccountId,
      chargesEnabled,
      transfersEnabled,
      detailsSubmitted,
      onboardingComplete,
    );
  } catch (error) {
    console.error("handleAccountUpdated error:", error);
    throw error;
  }
}

export const methods = {
  createEvent,
};
