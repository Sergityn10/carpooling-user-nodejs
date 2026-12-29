import prisma from "../lib/prisma.js";

/**
 * Bloquea la fila del pago hasta el fin de la transacción. Debe ser lo primero
 * que haga: así webhook y conciliación se turnan y no duplican movimientos.
 */
export async function lockPaymentIntent(tx, paymentIntentId) {
  await tx.$queryRaw`SELECT stripe_payment_id FROM payment_intents WHERE stripe_payment_id = ${paymentIntentId} FOR UPDATE`;
}

// Al devolver un cobro, al pasajero se le abona y al resto se le descuenta.
const REVERSAL_TYPES = {
  reservation_payment: "refund",
  reservation_revenue: "refund_reversal",
  commision: "refund_reversal",
};

/**
 * Apunta en el monedero los movimientos inversos de un pago reembolsado por
 * completo. Solo revierte lo que se llegó a apuntar. Idempotente.
 *
 * @returns {Promise<number>} movimientos creados.
 */
export async function reversePaymentInWallet(paymentIntentId) {
  return prisma.$transaction(async (tx) => {
    await lockPaymentIntent(tx, paymentIntentId);
    const entries = await tx.walletTransaction.findMany({
      where: {
        stripe_payment_intent_id: paymentIntentId,
        type: { in: [...Object.keys(REVERSAL_TYPES), "refund", "refund_reversal"] },
      },
    });

    const originals = entries.filter((e) => REVERSAL_TYPES[e.type]);
    const isReversed = (original) =>
      entries.some(
        (e) =>
          e.type === REVERSAL_TYPES[original.type] &&
          e.wallet_account_id === original.wallet_account_id &&
          e.amount === -original.amount,
      );

    let created = 0;
    for (const original of originals) {
      if (original.amount === 0 || isReversed(original)) continue;
      const amount = -original.amount;
      const account = await tx.walletAccount.update({
        where: { id: original.wallet_account_id },
        data: { balance: { increment: amount } },
        select: { balance: true },
      });
      const balanceAfter = Number(account.balance);
      await tx.walletTransaction.create({
        data: {
          wallet_account_id: original.wallet_account_id,
          user_id: original.user_id,
          currency: original.currency,
          id_reserva: original.id_reserva,
          type: REVERSAL_TYPES[original.type],
          amount,
          balance_before: balanceAfter - amount,
          balance_after: balanceAfter,
          description: `Reembolso: ${original.description ?? "Reserva"}`,
          stripe_payment_intent_id: paymentIntentId,
          status: "succeeded",
        },
      });
      created++;
    }
    return created;
  });
}

/**
 * Total ganado por un usuario como conductor, en céntimos: ingresos por reservas
 * menos los reembolsados. No baja al retirar dinero ni al pagar viajes como
 * pasajero. Lo que está en custodia no cuenta hasta que se le transfiere.
 */
export async function getDriverEarningsCents(userId, currency = "eur") {
  const { _sum } = await prisma.walletTransaction.aggregate({
    where: {
      user_id: String(userId),
      currency,
      type: { in: ["reservation_revenue", "refund_reversal"] },
    },
    _sum: { amount: true },
  });
  return Number(_sum.amount ?? 0);
}
