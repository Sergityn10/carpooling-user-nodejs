// Lógica pura (sin Stripe ni BD) para decidir cuándo capturar una
// preautorización antes de que Stripe la libere.

const DAY_MS = 24 * 60 * 60 * 1000;

// Margen de seguridad respecto a capture_before: si quedan menos horas que
// esto para que Stripe libere la retención, se captura ya.
// (Se lee en tiempo de ejecución para respetar dotenv.config()).
export function getSafetyMarginHours() {
  return parseInt(process.env.STRIPE_AUTOCAPTURE_MARGIN_HOURS ?? "36", 10);
}

// Respaldo cuando Stripe no informa capture_before.
export function getThresholdDays() {
  return parseInt(process.env.STRIPE_AUTOCAPTURE_DAYS ?? "5", 10);
}

/**
 * Decide si un PaymentIntent en requires_capture debe capturarse ya para no
 * perder la autorización. Usa la fecha real de caducidad que da Stripe
 * (latest_charge.payment_method_details.card.capture_before) y, si no está
 * disponible, la antigüedad del PaymentIntent (umbral en días).
 */
export function shouldAutoCapture(
  stripePI,
  {
    now = Date.now(),
    thresholdDays = getThresholdDays(),
    safetyMarginHours = getSafetyMarginHours(),
  } = {},
) {
  if (stripePI?.status !== "requires_capture") return false;

  const charge =
    stripePI.latest_charge && typeof stripePI.latest_charge === "object"
      ? stripePI.latest_charge
      : null;
  const captureBefore = charge?.payment_method_details?.card?.capture_before;

  if (captureBefore) {
    return captureBefore * 1000 - now <= safetyMarginHours * 60 * 60 * 1000;
  }

  const createdMs = Number(stripePI.created) * 1000;
  return now - createdMs >= thresholdDays * DAY_MS;
}

// A partir de cuántos días de antelación la reserva se cobra al momento y el
// dinero queda en custodia de la plataforma (la retención de tarjeta no
// aguantaría hasta el viaje).
export function getEscrowThresholdDays() {
  return parseFloat(process.env.STRIPE_ESCROW_THRESHOLD_DAYS ?? "6");
}

/**
 * true → cobro inmediato + custodia (separate charges and transfers).
 * false → preautorización con captura manual (destination charge).
 * Si no se conoce la fecha del viaje se usa custodia: nunca caduca.
 */
export function shouldUseEscrow(
  tripDate,
  { now = Date.now(), thresholdDays = getEscrowThresholdDays() } = {},
) {
  const tripMs = tripDate ? new Date(tripDate).getTime() : NaN;
  if (!Number.isFinite(tripMs)) return true;
  return tripMs - now > thresholdDays * DAY_MS;
}

// Horas tras la salida del viaje a partir de las que se libera la custodia
// automáticamente (deja margen para que se cancele o reclame).
export function getEscrowReleaseGraceHours() {
  return parseFloat(process.env.STRIPE_ESCROW_RELEASE_GRACE_HOURS ?? "24");
}

/**
 * ¿Toca liberar al conductor una reserva cobrada en custodia?
 */
export function isEscrowDueForRelease(
  paymentIntent,
  { now = Date.now(), graceHours = getEscrowReleaseGraceHours() } = {},
) {
  const metadata = paymentIntent?.metadata ?? {};
  if (metadata.escrow !== "true") return false;
  if (paymentIntent.status !== "succeeded") return false;
  if (metadata.escrow_transfer_id) return false;
  const tripMs = metadata.trip_date ? new Date(metadata.trip_date).getTime() : NaN;
  if (!Number.isFinite(tripMs)) return false;
  return now >= tripMs + graceHours * 60 * 60 * 1000;
}
