import Stripe from "stripe";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import { eventBus } from "./eventBus.js";
import { cacheService } from "./cacheService.js";
import {
  shouldAutoCapture,
  getSafetyMarginHours,
} from "../utils/stripeAuthWindow.js";
import { runEscrowReleaseOnce } from "./reservaPaymentService.js";
import {
  INCIDENT_TYPES,
  NO_CAPTURE_INCIDENT_TYPES,
} from "../constants/payments.js";
import {
  hasActiveIncident,
  openIncidentSafely,
} from "./paymentIncidentsService.js";

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const DEFAULT_THRESHOLD_DAYS = parseInt(
  process.env.STRIPE_AUTOCAPTURE_DAYS ?? "5",
  10,
);
const DEFAULT_INTERVAL_MS = parseInt(
  process.env.STRIPE_AUTOCAPTURE_INTERVAL_MS ?? "3600000", // 1 hora por defecto
  10,
);

let timerId = null;

/**
 * Ejecuta una pasada de captura automática para PaymentIntents cuya
 * preautorización está a punto de caducar en Stripe.
 *
 * Stripe es la fuente de verdad: se consultan directamente los PaymentIntents
 * en requires_capture en lugar de depender del estado local, que puede estar
 * desfasado o no existir (los webhooks llegan sin orden garantizado y, desde la
 * API 2022-08-01, el Checkout no crea el PaymentIntent hasta que se paga).
 */
async function runAutoCaptureOnce({
  thresholdDays = DEFAULT_THRESHOLD_DAYS,
  safetyMarginHours = getSafetyMarginHours(),
} = {}) {
  console.log(
    `[autoCaptureService] Revisando preautorizaciones (umbral: ${thresholdDays} días, margen: ${safetyMarginHours} h)...`,
  );

  const results = {
    total: 0,
    captured: [],
    alreadyCaptured: [],
    canceledOrExpired: [],
    notYetDue: [],
    errors: [],
  };

  const candidates = [];
  for await (const stripePI of stripe.paymentIntents.search({
    query: "status:'requires_capture'",
    limit: 100,
  })) {
    candidates.push(stripePI);
  }
  results.total = candidates.length;

  console.log(
    `[autoCaptureService] ${candidates.length} pagos en requires_capture en Stripe.`,
  );

  for (const searchResult of candidates) {
    let stripePI = searchResult;
    const pi = {
      stripe_payment_id: stripePI.id,
      id_reserva: stripePI.metadata?.id_reserva || null,
      amount: stripePI.amount,
      destination_account: null,
    };

    try {
      const localRow = await prisma.paymentIntent.findUnique({
        where: { stripe_payment_id: stripePI.id },
      });
      pi.id_reserva = pi.id_reserva || localRow?.id_reserva || null;
      pi.destination_account = localRow?.destination_account ?? null;

      // Solo pagos de esta aplicación (reservas o registrados en BD).
      if (!pi.id_reserva && !localRow) continue;

      // La búsqueda de Stripe es eventualmente consistente: releer el pago
      // (con el cargo expandido para conocer capture_before).
      stripePI = await stripe.paymentIntents.retrieve(searchResult.id, {
        expand: ["latest_charge"],
      });
      if (stripePI.status !== "requires_capture") {
        results.alreadyCaptured.push({
          payment_intent_id: pi.stripe_payment_id,
          id_reserva: pi.id_reserva,
          status: stripePI.status,
        });
        continue;
      }

      if (!shouldAutoCapture(stripePI, { thresholdDays, safetyMarginHours })) {
        results.notYetDue.push({
          payment_intent_id: pi.stripe_payment_id,
          id_reserva: pi.id_reserva,
        });
        continue;
      }

      // Reserva cancelada o pago duplicado: hay que devolverlo, no cobrarlo.
      if (await hasActiveIncident(stripePI.id, NO_CAPTURE_INCIDENT_TYPES)) {
        console.warn(
          `[autoCaptureService] ${stripePI.id} no se captura: tiene una incidencia abierta.`,
        );
        continue;
      }

      // La autorización está a punto de caducar: capturar ya.
      {
        console.log(
          `[autoCaptureService] Capturando automáticamente ${pi.stripe_payment_id} para reserva ${pi.id_reserva}...`,
        );

        const capturedPI = await stripe.paymentIntents.capture(
          pi.stripe_payment_id,
          {},
          { idempotencyKey: `autocapture-${pi.stripe_payment_id}` },
        );

        await prisma.paymentIntent.updateMany({
          where: { stripe_payment_id: pi.stripe_payment_id },
          data: { state: String(capturedPI.status) },
        });

        // Resolver usuarios para registrar en monedero y notificar
        let payerUserId =
          capturedPI.metadata?.id_user ?? capturedPI.metadata?.userId ?? null;
        let receiverUserId =
          capturedPI.metadata?.recipient_user_id ?? null;

        if (!payerUserId && capturedPI.customer) {
          const payer = await prisma.user.findFirst({
            where: { stripe_customer_account: String(capturedPI.customer) },
            select: { id: true },
          });
          payerUserId = payer?.id ?? null;
        }

        const destinationAccount =
          capturedPI.transfer_data?.destination ??
          capturedPI.metadata?.destination_account ??
          pi.destination_account;

        if (!receiverUserId && destinationAccount) {
          const receiver = await prisma.user.findFirst({
            where: { stripe_account: destinationAccount },
            select: { id: true },
          });
          receiverUserId = receiver?.id ?? null;
        }

        if (receiverUserId || destinationAccount) {
          await cacheService.invalidateBalance({
            userId: receiverUserId,
            stripeAccountId: destinationAccount,
          });
        }

        const grossAmountCents = Number(
          capturedPI.amount_received ?? capturedPI.amount ?? pi.amount,
        );
        const driverPriceCents = capturedPI.metadata?.driver_price_cents
          ? parseInt(capturedPI.metadata.driver_price_cents, 10)
          : Math.round(grossAmountCents / 1.15);
        const platformFeeCents = capturedPI.metadata?.platform_fee_cents
          ? parseInt(capturedPI.metadata.platform_fee_cents, 10)
          : grossAmountCents - driverPriceCents;

        if (pi.id_reserva) {
          try {
            await eventBus.paymentIntentCaptured(
              pi.stripe_payment_id,
              pi.id_reserva,
              grossAmountCents,
              String(capturedPI.currency ?? "eur").toLowerCase(),
              payerUserId,
              receiverUserId,
              driverPriceCents,
              platformFeeCents,
            );
          } catch (eventErr) {
            console.error(
              `[autoCaptureService] Error emitiendo payment_intent.captured:`,
              eventErr?.message ?? eventErr,
            );
          }
        }

        results.captured.push({
          payment_intent_id: pi.stripe_payment_id,
          id_reserva: pi.id_reserva,
          amount: grossAmountCents,
          status: capturedPI.status,
        });
      }
    } catch (err) {
      console.error(
        `[autoCaptureService] Error procesando captura de ${pi.stripe_payment_id}:`,
        err?.message ?? err,
      );
      await openIncidentSafely({
        paymentIntentId: pi.stripe_payment_id,
        type: INCIDENT_TYPES.CAPTURE_FAILED,
        error: err?.message ?? String(err),
        idReserva: pi.id_reserva,
      });
      results.errors.push({
        payment_intent_id: pi.stripe_payment_id,
        id_reserva: pi.id_reserva,
        error: err?.message ?? String(err),
      });
    }
  }

  console.log(
    `[autoCaptureService] Pasada finalizada. Capturados: ${results.captured.length}, Previamente capturados: ${results.alreadyCaptured.length}, Cancelados/Expirados: ${results.canceledOrExpired.length}, Aún en plazo: ${results.notYetDue.length}, Errores: ${results.errors.length}`,
  );

  return results;
}

/**
 * Inicia el cron / worker en segundo plano
 */
function startAutoCaptureJob({
  intervalMs = DEFAULT_INTERVAL_MS,
  thresholdDays = DEFAULT_THRESHOLD_DAYS,
} = {}) {
  if (process.env.STRIPE_AUTOCAPTURE_ENABLED === "false") {
    console.log("[autoCaptureService] Worker desactivado (STRIPE_AUTOCAPTURE_ENABLED=false)");
    return;
  }

  if (timerId) {
    clearInterval(timerId);
  }

  console.log(
    `[autoCaptureService] Iniciando worker de auto-captura (intervalo: ${intervalMs}ms, umbral: ${thresholdDays} días)`,
  );

  // Primera ejecución preventiva tras breve delay para no retrasar el boot inicial
  setTimeout(() => {
    runAutoCaptureOnce({ thresholdDays }).catch((err) => {
      console.error(
        "[autoCaptureService] Error en primera ejecución preventiva:",
        err?.message ?? err,
      );
    });
    runEscrowReleaseOnce().catch((err) => {
      console.error(
        "[autoCaptureService] Error en primera liberación de custodia:",
        err?.message ?? err,
      );
    });
  }, 10000);

  timerId = setInterval(() => {
    runAutoCaptureOnce({ thresholdDays }).catch((err) => {
      console.error(
        "[autoCaptureService] Error en ciclo de auto-captura:",
        err?.message ?? err,
      );
    });
    runEscrowReleaseOnce().catch((err) => {
      console.error(
        "[autoCaptureService] Error en ciclo de liberación de custodia:",
        err?.message ?? err,
      );
    });
  }, intervalMs);

  if (typeof timerId.unref === "function") {
    timerId.unref();
  }
}

function stopAutoCaptureJob() {
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
    console.log("[autoCaptureService] Worker de auto-captura detenido.");
  }
}

export const autoCaptureService = {
  shouldAutoCapture,
  runAutoCaptureOnce,
  startAutoCaptureJob,
  stopAutoCaptureJob,
};
