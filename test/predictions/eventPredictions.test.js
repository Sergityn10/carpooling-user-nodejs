import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

import {
  canViewEventPrediction,
  getParticipantsPrediction,
  recordParticipation,
  refreshUpcomingPredictions,
  resolveEventRef,
  toPredictionDto,
} from "../../app/services/eventPredictionService.js";
import { predictionsClient } from "../../app/services/predictionsClient.js";
import {
  handleEventCreated,
  messageToEventId,
} from "../../app/listeners/predictionListener.js";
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

function fakePrisma({
  platformEvents = [],
  serviceEvents = [],
  members = [],
  predictions = [],
} = {}) {
  const log = [];
  const store = [...predictions];
  return {
    store,
    log,
    platformEvent: {
      findUnique: async ({ where }) =>
        platformEvents.find((e) => e.id === where.id) ?? null,
      findMany: async ({ where }) =>
        platformEvents.filter(
          (e) => e.start_date > where.start_date.gt && e.start_date <= where.start_date.lte,
        ),
    },
    serviceEvent: {
      findUnique: async ({ where }) =>
        serviceEvents.find((e) => e.id === where.id) ?? null,
      findMany: async ({ where }) =>
        serviceEvents.filter(
          (e) =>
            e.start_at > where.start_at.gt &&
            e.start_at <= where.start_at.lte &&
            where.status.in.includes(e.status),
        ),
    },
    enterpriseMember: {
      findFirst: async ({ where }) =>
        members.find(
          (m) =>
            m.enterprise_id === where.enterprise_id &&
            m.user_id === where.user_id &&
            m.status === where.status &&
            where.role.in.includes(m.role),
        ) ?? null,
    },
    eventPrediction: {
      findFirst: async ({ where }) =>
        store
          .filter((p) => p.event_id === where.event_id && p.target === where.target)
          .sort((a, b) => b.created_at - a.created_at)[0] ?? null,
      findMany: async ({ where }) =>
        store.filter(
          (p) =>
            where.event_id.in.includes(p.event_id) &&
            p.target === where.target &&
            p.created_at >= where.created_at.gte,
        ),
      create: async ({ data }) => {
        const row = { id: `p${store.length + 1}`, created_at: NOW, ...data };
        store.push(row);
        return row;
      },
    },
    eventParticipationLog: {
      create: async ({ data }) => {
        log.push(data);
        return data;
      },
    },
  };
}

function fakeClient(response) {
  const calls = [];
  return {
    calls,
    predict: async (target, ref) => {
      calls.push({ target, ...ref });
      return typeof response === "function" ? response(ref) : response;
    },
  };
}

const SERVICE_RESPONSE = {
  value: 41.6,
  p10: 30.2,
  p90: 55.9,
  current: 12,
  horizon_days: 19.3,
  model_type: "baseline",
  model_version: "v1",
};

const futurePlatform = {
  id: "ev-1",
  enterprise_id: "ent-1",
  start_date: new Date("2026-06-20T19:00:00Z"),
};

function storedPrediction(overrides = {}) {
  return {
    id: "old",
    event_id: "ev-1",
    event_kind: "platform_event",
    target: "participants",
    horizon_days: 25,
    value: 30.4,
    p10: 20,
    p90: 40,
    current_participants: 8,
    model_type: "baseline",
    model_version: "v0",
    created_at: new Date(NOW.getTime() - 2 * HOUR),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------

describe("resolveEventRef", () => {
  it("resuelve eventos de plataforma y de servicio", async () => {
    const prisma = fakePrisma({
      platformEvents: [futurePlatform],
      serviceEvents: [{ id: "se-1", enterprise_id: "ent-2", start_at: NOW }],
    });
    assert.deepEqual(await resolveEventRef("ev-1", { prismaClient: prisma }), {
      id: "ev-1",
      kind: "platform_event",
      enterpriseId: "ent-1",
      startAt: futurePlatform.start_date,
    });
    assert.equal(
      (await resolveEventRef("se-1", { prismaClient: prisma })).kind,
      "service_event",
    );
    assert.equal(await resolveEventRef("nope", { prismaClient: prisma }), null);
  });
});

describe("canViewEventPrediction", () => {
  const ref = { id: "ev-1", enterpriseId: "ent-1" };
  const prisma = fakePrisma({
    members: [
      { enterprise_id: "ent-1", user_id: "manager", status: "ACTIVE", role: "MANAGER" },
      { enterprise_id: "ent-1", user_id: "employee", status: "ACTIVE", role: "EMPLOYEE" },
    ],
  });
  const can = (who) => canViewEventPrediction({ ...who, ref }, { prismaClient: prisma });

  it("permite admin, empresa organizadora y manager de la empresa", async () => {
    assert.equal(await can({ user: { id: "a", role: { name: "admin" } } }), true);
    assert.equal(await can({ enterprise: { id: "ent-1" } }), true);
    assert.equal(await can({ user: { id: "manager", role: { name: "user" } } }), true);
  });

  it("deniega a otras empresas, empleados rasos y eventos sin empresa", async () => {
    assert.equal(await can({ enterprise: { id: "ent-2" } }), false);
    assert.equal(await can({ user: { id: "employee", role: { name: "user" } } }), false);
    assert.equal(
      await canViewEventPrediction(
        { enterprise: { id: "ent-1" }, ref: { id: "x", enterpriseId: null } },
        { prismaClient: prisma },
      ),
      false,
    );
  });
});

describe("getParticipantsPrediction", () => {
  const ref = {
    id: "ev-1",
    kind: "platform_event",
    enterpriseId: "ent-1",
    startAt: futurePlatform.start_date,
  };

  it("sin predicción previa llama al servicio y la guarda", async () => {
    const prisma = fakePrisma();
    const client = fakeClient(SERVICE_RESPONSE);
    const dto = await getParticipantsPrediction(ref, { prismaClient: prisma, client, now: NOW });
    assert.equal(client.calls.length, 1);
    assert.deepEqual(client.calls[0], { target: "participants", eventId: "ev-1", kind: "platform_event" });
    assert.equal(prisma.store.length, 1);
    assert.equal(dto.value, 42);
    assert.equal(dto.p10, 30);
    assert.equal(dto.p90, 56);
    assert.equal(dto.current, 12);
    assert.equal(dto.stale, false);
  });

  it("reutiliza una predicción reciente sin llamar al servicio", async () => {
    const prisma = fakePrisma({ predictions: [storedPrediction()] });
    const client = fakeClient(SERVICE_RESPONSE);
    const dto = await getParticipantsPrediction(ref, { prismaClient: prisma, client, now: NOW });
    assert.equal(client.calls.length, 0);
    assert.equal(dto.model_version, "v0");
  });

  it("si la guardada es antigua y el servicio cae devuelve stale", async () => {
    const prisma = fakePrisma({
      predictions: [storedPrediction({ created_at: new Date(NOW.getTime() - 10 * HOUR) })],
    });
    const client = fakeClient(null);
    const dto = await getParticipantsPrediction(ref, { prismaClient: prisma, client, now: NOW });
    assert.equal(client.calls.length, 1);
    assert.equal(dto.stale, true);
    assert.equal(dto.value, 30);
  });

  it("sin datos y con el servicio caído devuelve null", async () => {
    const dto = await getParticipantsPrediction(ref, {
      prismaClient: fakePrisma(),
      client: fakeClient(null),
      now: NOW,
    });
    assert.equal(dto, null);
  });

  it("si el evento ya empezó conserva la última predicción previa", async () => {
    const prisma = fakePrisma({
      predictions: [storedPrediction({ created_at: new Date(NOW.getTime() - 48 * HOUR) })],
    });
    const client = fakeClient(SERVICE_RESPONSE);
    const startedRef = { ...ref, startAt: new Date(NOW.getTime() - HOUR) };
    const dto = await getParticipantsPrediction(startedRef, { prismaClient: prisma, client, now: NOW });
    assert.equal(client.calls.length, 0);
    assert.equal(dto.model_version, "v0");
  });

  it("agrupa peticiones simultáneas del mismo evento en una sola llamada", async () => {
    const prisma = fakePrisma();
    let release;
    const gate = new Promise((r) => (release = r));
    const calls = [];
    const client = {
      predict: async (target, r) => {
        calls.push(r);
        await gate;
        return SERVICE_RESPONSE;
      },
    };
    const a = getParticipantsPrediction(ref, { prismaClient: prisma, client, now: NOW });
    const b = getParticipantsPrediction(ref, { prismaClient: prisma, client, now: NOW });
    await new Promise((r) => setImmediate(r));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(calls.length, 1);
    assert.equal(prisma.store.length, 1);
    assert.equal(ra.value, rb.value);
  });

  it("ignora respuestas sin valor numérico", async () => {
    const prisma = fakePrisma();
    const dto = await getParticipantsPrediction(ref, {
      prismaClient: prisma,
      client: fakeClient({ value: "nope" }),
      now: NOW,
    });
    assert.equal(dto, null);
    assert.equal(prisma.store.length, 0);
  });
});

describe("refreshUpcomingPredictions", () => {
  it("refresca solo eventos próximos sin predicción reciente", async () => {
    const prisma = fakePrisma({
      platformEvents: [
        futurePlatform,
        { id: "ev-fresh", enterprise_id: null, start_date: new Date("2026-06-10T10:00:00Z") },
        { id: "ev-far", enterprise_id: null, start_date: new Date("2026-12-01T10:00:00Z") },
        { id: "ev-past", enterprise_id: null, start_date: new Date("2026-05-01T10:00:00Z") },
      ],
      serviceEvents: [
        { id: "se-ok", enterprise_id: "ent", start_at: new Date("2026-06-15T10:00:00Z"), status: "approved" },
        { id: "se-draft", enterprise_id: "ent", start_at: new Date("2026-06-15T10:00:00Z"), status: "draft" },
      ],
      predictions: [storedPrediction({ event_id: "ev-fresh", created_at: new Date(NOW.getTime() - HOUR) })],
    });
    const client = fakeClient(SERVICE_RESPONSE);
    const result = await refreshUpcomingPredictions({ prismaClient: prisma, client, now: NOW });
    assert.deepEqual(result, { checked: 3, refreshed: 2, failed: 0 });
    assert.deepEqual(
      client.calls.map((c) => c.eventId).sort(),
      ["ev-1", "se-ok"],
    );
  });
});

describe("recordParticipation", () => {
  it("guarda altas y bajas y no lanza si la BD falla", async () => {
    const prisma = fakePrisma();
    await recordParticipation(
      { eventId: "ev-1", kind: "platform_event", userId: "u1", action: "join" },
      { prismaClient: prisma },
    );
    await recordParticipation(
      { eventId: "ev-1", kind: "platform_event", userId: "u1", action: "bogus" },
      { prismaClient: prisma },
    );
    assert.equal(prisma.log.length, 1);
    const broken = {
      eventParticipationLog: {
        create: async () => {
          throw new Error("table missing");
        },
      },
    };
    await recordParticipation(
      { eventId: "ev-1", kind: "platform_event", userId: "u1", action: "leave" },
      { prismaClient: broken },
    );
  });
});

describe("predictionListener", () => {
  it("extrae el id según la routing key", () => {
    assert.equal(messageToEventId("platform_event.created", { data: { event_id: "a" } }), "a");
    assert.equal(
      messageToEventId("enterprise_service_event.created", { data: { service_event_id: "b" } }),
      "b",
    );
    assert.equal(messageToEventId("platform_event.updated", { data: { event_id: "a" } }), null);
  });

  it("predice al crear y nunca lanza", async () => {
    const prisma = fakePrisma({ platformEvents: [futurePlatform] });
    const ok = await handleEventCreated("ev-1", {
      prismaClient: prisma,
      client: fakeClient(SERVICE_RESPONSE),
    });
    assert.deepEqual(ok, { skipped: false, value: 41.6 });
    assert.equal(prisma.store.length, 1);

    assert.equal((await handleEventCreated("nope", { prismaClient: prisma })).reason, "not_found");
    assert.equal(
      (await handleEventCreated("ev-1", { prismaClient: prisma, client: fakeClient(null) })).reason,
      "service_unavailable",
    );
    const boom = {
      platformEvent: {
        findUnique: async () => {
          throw new Error("db down");
        },
      },
    };
    assert.equal((await handleEventCreated("ev-1", { prismaClient: boom })).reason, "error");
  });
});

describe("predictionsClient", () => {
  it("envía la API key y devuelve null ante errores", async () => {
    process.env.INTERNAL_SERVICE_API_KEY = "k";
    process.env.PREDICTION_SERVICE_URL = "http://pred:8000/";
    let seen;
    const ok = await predictionsClient.predict(
      "participants",
      { eventId: "ev-1", kind: "platform_event" },
      {
        fetchImpl: async (url, init) => {
          seen = { url, init };
          return { ok: true, json: async () => SERVICE_RESPONSE };
        },
      },
    );
    assert.equal(ok.value, 41.6);
    assert.equal(seen.url, "http://pred:8000/v1/predict/participants");
    assert.equal(seen.init.headers["X-Service-Api-Key"], "k");
    assert.deepEqual(JSON.parse(seen.init.body), { event_id: "ev-1", kind: "platform_event" });

    const notOk = await predictionsClient.predict("participants", { eventId: "x" }, {
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(notOk, null);
    const thrown = await predictionsClient.predict("participants", { eventId: "x" }, {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(thrown, null);
  });
});

describe("toPredictionDto", () => {
  it("redondea y expone los campos públicos", () => {
    const dto = toPredictionDto(storedPrediction());
    assert.equal(dto.value, 30);
    assert.equal(dto.current, 8);
    assert.equal(dto.stale, false);
    assert.equal(toPredictionDto(null), null);
  });
});
