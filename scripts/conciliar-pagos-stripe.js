// Concilia los pagos locales con Stripe. SOLO LECTURA: únicamente SELECT en las
// bases de datos y retrieve en Stripe. No corrige nada.
//
// Uso (desde carpooling-user):
//   node scripts/conciliar-pagos-stripe.js [--json] [ruta/al/.env/de/trayectos]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import Stripe from "stripe";
import { PrismaClient } from "@prisma/client";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const asJson = args.includes("--json");
const tripsEnvPath =
  args.find((a) => !a.startsWith("--")) ??
  path.join(here, "../../Carpooling-trayectos-express/.env");

const readEnv = (file) => dotenv.parse(fs.readFileSync(file));
const usersEnv = readEnv(path.join(here, "../.env"));
const tripsEnv = readEnv(tripsEnvPath);

if (!/^(sk|rk)_test_/.test(usersEnv.STRIPE_SECRET_KEY ?? "")) {
  throw new Error("Abortado: STRIPE_SECRET_KEY no es una clave de test.");
}
for (const env of [usersEnv, tripsEnv]) {
  const { hostname } = new URL(env.DATABASE_URL);
  if (!["localhost", "127.0.0.1"].includes(hostname)) {
    throw new Error("Abortado: la base de datos no es local.");
  }
}

const stripe = new Stripe(usersEnv.STRIPE_SECRET_KEY);
const usersDb = new PrismaClient({ datasourceUrl: usersEnv.DATABASE_URL });
const tripsDb = new PrismaClient({ datasourceUrl: tripsEnv.DATABASE_URL });

// Resuelve un pi_... o cs_... a su estado real en Stripe.
const cache = new Map();
async function fetchStripe(id) {
  if (!id) return { status: "sin_id" };
  if (cache.has(id)) return cache.get(id);
  let result;
  try {
    let pi;
    if (id.startsWith("cs_")) {
      const session = await stripe.checkout.sessions.retrieve(id, {
        expand: ["payment_intent.latest_charge"],
      });
      pi = session.payment_intent;
      if (!pi) result = { status: `checkout_${session.status}` };
    } else {
      pi = await stripe.paymentIntents.retrieve(id, {
        expand: ["latest_charge"],
      });
    }
    if (pi) {
      result = {
        id: pi.id,
        // Al liberar una retención sin cobrar, Stripe también marca el cargo como
        // refunded: solo es un reembolso real si el pago llegó a cobrarse.
        status:
          pi.status === "succeeded" && pi.latest_charge?.refunded
            ? "refunded"
            : pi.status,
        canceled_at: pi.canceled_at,
        cancellation_reason: pi.cancellation_reason ?? null,
        capture_method: pi.capture_method,
        received: pi.amount_received,
      };
    }
  } catch (err) {
    // Solo "no existe" es un dato; un fallo de red o de clave invalida el informe.
    if (err?.code !== "resource_missing") throw err;
    result = { status: "no_existe_en_stripe" };
  }
  cache.set(id, result);
  return result;
}

function classifyReserva(reserva, real) {
  const paidLocally = reserva.status === "completed";
  if (paidLocally) {
    if (real.status === "succeeded") return "OK_cobrada";
    if (real.status === "requires_capture") return "RETENIDA_no_cobrada";
    if (real.status === "canceled") return "FALSO_COBRO_autorizacion_cancelada";
    if (real.status === "refunded") return "FALSO_COBRO_reembolsada";
    return `FALSO_COBRO_${real.status}`;
  }
  if (["succeeded", "requires_capture"].includes(real.status)) {
    return `DINERO_EN_STRIPE_reserva_${reserva.status}`;
  }
  return "OK_no_pagada";
}

const countBy = (rows, key) =>
  rows.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] ?? 0) + 1 }), {});

try {
  const reservas = await tripsDb.$queryRawUnsafe(`
    SELECT r.id_reserva, r.status, r.stripe_payment_intent_id AS pi,
           r.stripe_checkout_session_id AS cs,
           r.stripe_payment_intent_status AS pi_status_local,
           r.trip_outcome, r.created_at, t.status AS trayecto, t.hora
    FROM reservas r LEFT JOIN trayectos t ON t.id = r.id_trayecto
    WHERE r.stripe_payment_intent_id IS NOT NULL
       OR r.stripe_checkout_session_id IS NOT NULL
    ORDER BY r.created_at`);
  const pagos = await usersDb.$queryRawUnsafe(`
    SELECT stripe_payment_id AS pi, state, amount, id_reserva, created_at
    FROM payment_intents ORDER BY created_at`);
  const ledger = await usersDb.$queryRawUnsafe(`
    SELECT DISTINCT stripe_payment_intent_id AS pi FROM wallet_transactions
    WHERE type = 'reservation_payment' AND stripe_payment_intent_id IS NOT NULL`);
  const eventos = await usersDb.$queryRawUnsafe(`
    SELECT event_type, status, COUNT(*) AS n FROM events
    WHERE source = 'stripe' GROUP BY event_type, status ORDER BY event_type`);

  const inLedger = new Set(ledger.map((l) => l.pi));

  const reservaRows = [];
  for (const r of reservas) {
    const real = await fetchStripe(r.pi || r.cs);
    reservaRows.push({
      reserva: r.id_reserva,
      creada: r.created_at?.toISOString?.().slice(0, 10),
      trayecto: r.trayecto,
      outcome: r.trip_outcome,
      local: r.status,
      stripe: real.status,
      motivo: real.cancellation_reason ?? "",
      pi: real.id ?? r.pi ?? r.cs,
      resultado: classifyReserva(r, real),
    });
  }

  const pagoRows = [];
  for (const p of pagos) {
    const real = await fetchStripe(p.pi);
    const charged = real.status === "succeeded";
    pagoRows.push({
      pi: p.pi,
      creado: p.created_at?.toISOString?.().slice(0, 10),
      local: p.state,
      stripe: real.status,
      importe: p.amount,
      coincide: p.state === real.status,
      en_monedero: inLedger.has(p.pi),
      cobrado_sin_apunte: charged && !inLedger.has(p.pi),
      apunte_sin_cobro: !charged && inLedger.has(p.pi),
    });
  }

  const report = {
    reservas: { total: reservaRows.length, resumen: countBy(reservaRows, "resultado") },
    pagos: {
      total: pagoRows.length,
      transiciones: countBy(
        pagoRows.map((p) => ({ t: `${p.local} -> ${p.stripe}` })),
        "t",
      ),
      cobrado_sin_apunte: pagoRows.filter((p) => p.cobrado_sin_apunte).length,
      apunte_sin_cobro: pagoRows.filter((p) => p.apunte_sin_cobro).length,
    },
    eventos: eventos.map((e) => ({ ...e, n: Number(e.n) })),
  };

  if (asJson) {
    console.log(JSON.stringify({ ...report, reservaRows, pagoRows }, null, 2));
  } else {
    console.log(`\nRESERVAS CON PAGO (${report.reservas.total})`);
    console.table(report.reservas.resumen);
    console.log("Reservas con diferencias:");
    console.table(reservaRows.filter((r) => !r.resultado.startsWith("OK_")));
    console.log(`\nPAYMENT_INTENTS: estado local -> Stripe (${report.pagos.total})`);
    console.table(report.pagos.transiciones);
    console.log("Cobrados sin apunte en monedero:", report.pagos.cobrado_sin_apunte);
    console.log("Con apunte en monedero pero sin cobro:", report.pagos.apunte_sin_cobro);
    console.log("\nWEBHOOKS RECIBIDOS");
    console.table(report.eventos);
  }
} finally {
  await usersDb.$disconnect();
  await tripsDb.$disconnect();
}
