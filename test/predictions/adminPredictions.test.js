import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

import {
  computeAccuracy,
  getAccuracyReport,
  horizonBucket,
  listPastPredictions,
  listUpcomingPredictions,
} from "../../app/services/adminPredictionsService.js";
import { buildAdminPredictionsController } from "../../app/controllers/adminPredictions.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import rabbitmqConsumer from "../../app/lib/rabbitmqConsumer.js";
import prismaGlobal from "../../app/lib/prisma.js";

after(async () => {
  await rabbitmq.close().catch(() => {});
  await rabbitmqConsumer.close?.().catch(() => {});
  await prismaGlobal.$disconnect().catch(() => {});
});

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const NOW = new Date("2026-06-01T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (ms) => new Date(NOW.getTime() + ms);

const inRange = (value, range) => {
  if (range.gt && !(value > range.gt)) return false;
  if (range.lte && !(value <= range.lte)) return false;
  return true;
};

function fakePrisma({
  platformEvents = [],
  serviceEvents = [],
  platformParticipants = [],
  serviceParticipants = [],
  predictions = [],
} = {}) {
  const calls = { prediction: 0, groupBy: 0 };
  const countBy = (list, key, ids) => {
    const counts = new Map();
    for (const p of list) {
      if (!ids.includes(p[key])) continue;
      counts.set(p[key], (counts.get(p[key]) ?? 0) + 1);
    }
    return [...counts].map(([id, n]) => ({ [key]: id, _count: { _all: n } }));
  };
  return {
    calls,
    platformEvent: {
      findMany: async ({ where }) =>
        platformEvents.filter((e) => inRange(e.start_date, where.start_date)),
    },
    serviceEvent: {
      findMany: async ({ where }) =>
        serviceEvents.filter(
          (e) =>
            inRange(e.start_at, where.start_at) &&
            where.status.in.includes(e.status),
        ),
    },
    eventParticipant: {
      groupBy: async ({ where }) => {
        calls.groupBy += 1;
        return countBy(platformParticipants, "event_id", where.event_id.in);
      },
    },
    serviceEventParticipant: {
      groupBy: async ({ where }) => {
        calls.groupBy += 1;
        return countBy(
          serviceParticipants,
          "service_event_id",
          where.service_event_id.in,
        );
      },
    },
    eventPrediction: {
      findMany: async ({ where }) => {
        calls.prediction += 1;
        return predictions
          .filter(
            (p) =>
              where.event_id.in.includes(p.event_id) &&
              p.target === where.target,
          )
          .sort((a, b) => b.created_at - a.created_at);
      },
    },
  };
}

function prediction(overrides) {
  return {
    id: `p-${Math.random()}`,
    event_kind: "platform_event",
    target: "participants",
    horizon_days: 5,
    value: 40,
    p10: 30,
    p90: 50,
    current_participants: 10,
    model_type: "baseline",
    model_version: "v1",
    created_at: at(-HOUR),
    ...overrides,
  };
}

const participants = (eventId, n, key = "event_id") =>
  Array.from({ length: n }, (_, i) => ({ [key]: eventId, user_id: `u${i}` }));

// ---------------------------------------------------------------------------

describe("horizonBucket", () => {
  it("usa los mismos tramos (low, high] que prediction-service", () => {
    assert.equal(horizonBucket(0), "<=1d");
    assert.equal(horizonBucket(1), "<=1d");
    assert.equal(horizonBucket(1.5), "1-3d");
    assert.equal(horizonBucket(3), "1-3d");
    assert.equal(horizonBucket(7), "3-7d");
    assert.equal(horizonBucket(14), "7-14d");
    assert.equal(horizonBucket(30), "14-30d");
    assert.equal(horizonBucket(45), ">30d");
  });
});

describe("computeAccuracy", () => {
  const rows = [
    // ev-a: real 100. Dos previsiones: a 10 días (80, dentro) y a 0.5 días (95, dentro).
    { event_id: "a", name: "A", actual: 100, value: 80, p10: 70, p90: 110, horizon_days: 10, model_type: "baseline", model_version: "v1", is_last: false },
    { event_id: "a", name: "A", actual: 100, value: 95, p10: 90, p90: 105, horizon_days: 0.5, model_type: "gbm", model_version: "v2", is_last: true },
    // ev-b: real 50. Una previsión a 2 días de 70 (fuera del rango 60–80).
    { event_id: "b", name: "B", actual: 50, value: 70, p10: 60, p90: 80, horizon_days: 2, model_type: "gbm", model_version: "v2", is_last: true },
  ];

  it("calcula MAE, WAPE, cobertura y sesgo sobre todas las previsiones", () => {
    const r = computeAccuracy(rows);
    assert.equal(r.n_events, 2);
    assert.equal(r.n_predictions, 3);
    // errores 20, 5, 20 → MAE 15; WAPE 45 / 250 = 0.18
    assert.equal(r.overall.mae, 15);
    assert.equal(r.overall.wape, 0.18);
    assert.equal(r.overall.coverage, 0.6667);
    // sesgo (−20 −5 +20) / 3
    assert.equal(r.overall.bias, -1.67);
  });

  it("separa la última previsión de cada evento", () => {
    const r = computeAccuracy(rows);
    assert.equal(r.final.n, 2);
    assert.equal(r.final.mae, 12.5);
    assert.equal(r.final.wape, 0.1667);
    assert.equal(r.final.coverage, 0.5);
  });

  it("desglosa por horizonte con todos los tramos, aunque estén vacíos", () => {
    const r = computeAccuracy(rows);
    assert.deepEqual(
      r.by_horizon.map((b) => [b.bucket, b.n, b.mae]),
      [
        ["<=1d", 1, 5],
        ["1-3d", 1, 20],
        ["3-7d", 0, null],
        ["7-14d", 1, 20],
        ["14-30d", 0, null],
        [">30d", 0, null],
      ],
    );
  });

  it("desglosa por versión de modelo, de más a menos previsiones", () => {
    const r = computeAccuracy(rows);
    assert.deepEqual(
      r.by_model.map((m) => [m.model_type, m.model_version, m.n, m.mae]),
      [
        ["gbm", "v2", 2, 12.5],
        ["baseline", "v1", 1, 20],
      ],
    );
  });

  it("ordena los mayores errores por la última previsión", () => {
    const r = computeAccuracy(rows);
    assert.deepEqual(
      r.worst.map((w) => [w.event_id, w.abs_error, w.in_range]),
      [
        ["b", 20, false],
        ["a", 5, true],
      ],
    );
  });

  it("sin datos devuelve métricas nulas", () => {
    const r = computeAccuracy([]);
    assert.equal(r.n_events, 0);
    assert.equal(r.overall.mae, null);
    assert.equal(r.overall.wape, null);
    assert.equal(r.overall.coverage, null);
    assert.deepEqual(r.worst, []);
  });

  it("WAPE nulo si el total real es 0", () => {
    const r = computeAccuracy([
      { event_id: "z", actual: 0, value: 3, p10: 0, p90: 5, horizon_days: 1, model_type: "b", model_version: "1", is_last: true },
    ]);
    assert.equal(r.overall.mae, 3);
    assert.equal(r.overall.wape, null);
  });
});

describe("listUpcomingPredictions", () => {
  const platformEvents = [
    {
      id: "ev-near",
      name: "Concierto",
      start_date: at(3 * DAY),
      enterprise: { id: "ent-1", name: "Acme Eventos" },
      company: null,
    },
    {
      id: "ev-far",
      name: "Festival",
      start_date: at(20 * DAY),
      enterprise: null,
      company: { id: "co-1", name: "Promotora Sur" },
    },
    // Fuera de la ventana
    { id: "ev-out", name: "Lejano", start_date: at(90 * DAY), enterprise: null, company: null },
    { id: "ev-past", name: "Pasado", start_date: at(-DAY), enterprise: null, company: null },
  ];
  const serviceEvents = [
    {
      id: "sv-1",
      title: "Congreso",
      start_at: at(10 * DAY),
      status: "approved",
      enterprise: { id: "ent-2", name: "Congresos SL" },
    },
    {
      id: "sv-cancel",
      title: "Cancelado",
      start_at: at(5 * DAY),
      status: "canceled",
      enterprise: { id: "ent-2", name: "Congresos SL" },
    },
  ];

  const prisma = () =>
    fakePrisma({
      platformEvents,
      serviceEvents,
      platformParticipants: [...participants("ev-near", 30), ...participants("ev-far", 4)],
      serviceParticipants: participants("sv-1", 7, "service_event_id"),
      predictions: [
        prediction({ event_id: "ev-near", value: 119.6, p10: 90, p90: 150, created_at: at(-2 * HOUR) }),
        prediction({ event_id: "ev-near", value: 80, model_version: "v0", created_at: at(-3 * DAY) }),
        prediction({ event_id: "sv-1", event_kind: "service_event", value: 20, created_at: at(-10 * HOUR) }),
      ],
    });

  it("lista los eventos de la ventana ordenados por fecha con su última predicción", async () => {
    const p = prisma();
    const result = await listUpcomingPredictions({ days: 60 }, { prismaClient: p, now: NOW });
    assert.deepEqual(
      result.data.map((r) => r.event_id),
      ["ev-near", "sv-1", "ev-far"],
    );
    const near = result.data[0];
    assert.equal(near.name, "Concierto");
    assert.deepEqual(near.organizer, { type: "enterprise", id: "ent-1", name: "Acme Eventos" });
    assert.equal(near.current, 30);
    assert.equal(near.days_until, 3);
    assert.equal(near.prediction.value, 120);
    assert.equal(near.prediction.model_version, "v1");
    assert.equal(near.prediction.stale, false);
    assert.equal(near.age_hours, 2);

    const far = result.data[2];
    assert.deepEqual(far.organizer, { type: "company", id: "co-1", name: "Promotora Sur" });
    assert.equal(far.prediction, null);
    assert.equal(far.current, 4);

    // Consultas por lotes: una para predicciones y una groupBy por tipo.
    assert.equal(p.calls.prediction, 1);
    assert.equal(p.calls.groupBy, 2);
  });

  it("marca como desactualizada una predicción más antigua que el máximo", async () => {
    const result = await listUpcomingPredictions({}, { prismaClient: prisma(), now: NOW });
    const sv = result.data.find((r) => r.event_id === "sv-1");
    assert.equal(sv.kind, "service_event");
    assert.equal(sv.name, "Congreso");
    assert.equal(sv.current, 7);
    assert.equal(sv.prediction.stale, true);
  });

  it("filtra por tipo, búsqueda (nombre u organizador) y pagina", async () => {
    const byKind = await listUpcomingPredictions(
      { kind: "service_event" },
      { prismaClient: prisma(), now: NOW },
    );
    assert.deepEqual(byKind.data.map((r) => r.event_id), ["sv-1"]);

    const byOrganizer = await listUpcomingPredictions(
      { q: "promotora" },
      { prismaClient: prisma(), now: NOW },
    );
    assert.deepEqual(byOrganizer.data.map((r) => r.event_id), ["ev-far"]);

    const page2 = await listUpcomingPredictions(
      { page: 2, limit: 2 },
      { prismaClient: prisma(), now: NOW },
    );
    assert.deepEqual(page2.data.map((r) => r.event_id), ["ev-far"]);
    assert.deepEqual(page2.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });
  });
});

describe("listPastPredictions y getAccuracyReport", () => {
  const platformEvents = [
    {
      id: "past-1",
      name: "Concierto pasado",
      start_date: at(-5 * DAY),
      enterprise: { id: "ent-1", name: "Acme" },
      company: null,
    },
    {
      id: "past-2",
      name: "Sin predicción",
      start_date: at(-2 * DAY),
      enterprise: null,
      company: null,
    },
    {
      id: "past-3",
      name: "Fiesta",
      start_date: at(-1 * DAY),
      enterprise: null,
      company: null,
    },
  ];
  const predictions = [
    // past-1 (real 40): a 8 días 30 (dentro 20–45) y a 1 día 38 (dentro). Y una posterior al inicio, que se ignora.
    prediction({ event_id: "past-1", value: 30, p10: 20, p90: 45, horizon_days: 8, created_at: at(-13 * DAY) }),
    prediction({ event_id: "past-1", value: 38, p10: 35, p90: 45, horizon_days: 1, created_at: at(-6 * DAY) }),
    prediction({ event_id: "past-1", value: 999, p10: 999, p90: 999, horizon_days: 0, created_at: at(-4 * DAY) }),
    // past-3 (real 10): a 2 días 25 (fuera 20–30)
    prediction({ event_id: "past-3", value: 25, p10: 20, p90: 30, horizon_days: 2, created_at: at(-3 * DAY) }),
  ];
  const prisma = () =>
    fakePrisma({
      platformEvents,
      platformParticipants: [...participants("past-1", 40), ...participants("past-3", 10)],
      predictions,
    });

  it("lista solo eventos con previsión previa al inicio, del más reciente al más antiguo", async () => {
    const result = await listPastPredictions({ days: 30 }, { prismaClient: prisma(), now: NOW });
    assert.deepEqual(
      result.data.map((r) => [r.event_id, r.actual, r.predicted, r.abs_error, r.in_range]),
      [
        ["past-3", 10, 25, 15, false],
        ["past-1", 40, 38, 2, true],
      ],
    );
  });

  it("calcula la precisión con todas las previsiones previas al inicio", async () => {
    const report = await getAccuracyReport({ days: 30 }, { prismaClient: prisma(), now: NOW });
    assert.equal(report.days, 30);
    assert.equal(report.n_events, 2);
    assert.equal(report.n_predictions, 3);
    // errores 10, 2, 15 → MAE 9; WAPE 27 / 90 = 0.3
    assert.equal(report.overall.mae, 9);
    assert.equal(report.overall.wape, 0.3);
    assert.equal(report.overall.coverage, 0.6667);
    assert.equal(report.worst[0].event_id, "past-3");
  });

  it("devuelve un informe vacío si no hay eventos terminados", async () => {
    const report = await getAccuracyReport({ days: 30 }, { prismaClient: fakePrisma(), now: NOW });
    assert.equal(report.n_events, 0);
    assert.equal(report.overall.mae, null);
  });
});

// ---------------------------------------------------------------------------
// Controlador
// ---------------------------------------------------------------------------

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function invoke(handler, req = {}) {
  const res = fakeRes();
  let error = null;
  await handler({ query: {}, params: {}, ...req }, res, (err) => {
    error = err ?? null;
  });
  return { res, error };
}

const offlineClient = {
  getModels: async () => null,
  train: async () => null,
  predict: async () => null,
};

describe("adminPredictions controller", () => {
  it("models devuelve online: false si el servicio no responde", async () => {
    const ctrl = buildAdminPredictionsController({ client: offlineClient });
    const { res, error } = await invoke(ctrl.getModels);
    assert.equal(error, null);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data, { online: false, models: null });
  });

  it("models devuelve online: true y los modelos si responde", async () => {
    const models = { participants: { model_type: "gbm", version: "v9" } };
    const ctrl = buildAdminPredictionsController({
      client: { ...offlineClient, getModels: async () => models },
    });
    const { res } = await invoke(ctrl.getModels);
    assert.deepEqual(res.body.data, { online: true, models });
  });

  it("train responde 503 si el cliente devuelve null", async () => {
    const ctrl = buildAdminPredictionsController({ client: offlineClient });
    const { res, error } = await invoke(ctrl.train);
    assert.equal(res.statusCode, null);
    assert.equal(error.statusCode, 503);
    assert.equal(error.errorCode, "PREDICTION_SERVICE_UNAVAILABLE");
  });

  it("train devuelve campeón, versión y backtest", async () => {
    const calls = [];
    const ctrl = buildAdminPredictionsController({
      client: {
        ...offlineClient,
        train: async (target) => {
          calls.push(target);
          return {
            target: "participants",
            model_type: "gbm",
            version: "20260601T000000Z",
            trained_at: "2026-06-01T00:00:00",
            n_entities: 300,
            n_rows: 2000,
            source: "mysql",
            candidates: ["baseline", "gbm"],
            backtest: { gbm: { wape: 0.2 } },
          };
        },
      },
    });
    const { res } = await invoke(ctrl.train);
    assert.deepEqual(calls, ["participants"]);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.champion, "gbm");
    assert.equal(res.body.data.version, "20260601T000000Z");
    assert.deepEqual(res.body.data.backtest, { gbm: { wape: 0.2 } });
  });

  it("refresh: 404 si el evento no existe y 503 si el servicio falla", async () => {
    const missing = buildAdminPredictionsController({ resolveRef: async () => null });
    const r1 = await invoke(missing.refreshEvent, { params: { id: "x" } });
    assert.equal(r1.error.statusCode, 404);

    const failing = buildAdminPredictionsController({
      resolveRef: async (id) => ({ id, kind: "platform_event" }),
      refresh: async () => null,
    });
    const r2 = await invoke(failing.refreshEvent, { params: { id: "x" } });
    assert.equal(r2.error.statusCode, 503);
  });

  it("refresh devuelve el DTO de la nueva predicción", async () => {
    const ctrl = buildAdminPredictionsController({
      resolveRef: async (id) => ({ id, kind: "platform_event" }),
      refresh: async (ref) =>
        prediction({ event_id: ref.id, value: 41.6, p10: 30.2, p90: 55.9 }),
    });
    const { res } = await invoke(ctrl.refreshEvent, { params: { id: "ev-1" } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.event_id, "ev-1");
    assert.equal(res.body.data.value, 42);
    assert.equal(res.body.data.stale, false);
  });

  it("listEvents elige upcoming o past según scope", async () => {
    const seen = [];
    const ctrl = buildAdminPredictionsController({
      service: {
        listUpcomingPredictions: async (p) => {
          seen.push(["upcoming", p]);
          return { data: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } };
        },
        listPastPredictions: async (p) => {
          seen.push(["past", p]);
          return { data: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } };
        },
        getAccuracyReport: async () => ({}),
      },
    });
    const a = await invoke(ctrl.listEvents, { query: { scope: "past", days: 30 } });
    await invoke(ctrl.listEvents, { query: { scope: "upcoming", days: 60 } });
    assert.equal(a.res.body.scope, "past");
    assert.deepEqual(seen, [
      ["past", { days: 30 }],
      ["upcoming", { days: 60 }],
    ]);
  });
});
