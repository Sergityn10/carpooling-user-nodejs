import prisma from "../lib/prisma.js";
import AppError from "../utils/appError.js";

export const isAdminUser = (user) => user?.role?.name === "admin" || user?.role === "admin";

/**
 * Relación de un usuario con un pago: "admin", "payer", "driver" o null.
 */
export function paymentRole(paymentIntent, user) {
  if (!user?.id) return null;
  if (isAdminUser(user)) return "admin";
  const id = String(user.id);
  const metadata = paymentIntent?.metadata ?? {};
  const customer = paymentIntent?.customer?.id ?? paymentIntent?.customer ?? null;
  if (
    metadata.id_user === id ||
    metadata.userId === id ||
    (customer && customer === user.stripe_customer_account)
  ) {
    return "payer";
  }
  const destination =
    paymentIntent?.transfer_data?.destination?.id ??
    paymentIntent?.transfer_data?.destination ??
    metadata.destination_account ??
    null;
  if (
    metadata.recipient_user_id === id ||
    (destination && destination === user.stripe_account)
  ) {
    return "driver";
  }
  return null;
}

/** Lanza 403 si administración ha bloqueado las reservas de pago del usuario. */
export async function assertPaymentsAllowed(userId) {
  const config = await prisma.walletConfig.findUnique({
    where: { user_id: String(userId) },
    select: { payments_enabled: true },
  });
  if (config && config.payments_enabled === false) {
    throw new AppError(
      "No puedes hacer reservas de pago porque tienes un pago pendiente. Contacta con soporte.",
      403,
      "PAYMENTS_BLOCKED",
    );
  }
}
