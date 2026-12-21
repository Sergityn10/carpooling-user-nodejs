import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

import { EventAlertFactory } from "../../app/services/eventAlerts/eventAlertFactory.js";
import { EventAlertsService } from "../../app/services/eventAlerts/eventAlertsService.js";
import {
  buildAlertOrFilters,
  resolveAlertMatch,
  findRecipients,
  groupByReason,
  chunkUserIds,
  buildEventAlertMatchedData,
  buildBatchFallbackPayload,
  processEventAlertMatches,
} from "../../app/services/eventAlerts/eventAlertsMatcherService.js";
import {
  handleEventPublished,
  messageToEventRef,
} from "../../app/listeners/eventAlertsListener.js";
import {
  createEventAlertSchema,
  setEventAlertActiveSchema,
} from "../../app/schemas/eventAlerts.js";
import { MAX_ALERTS_PER_USER } from "../../app/constants/eventAlerts.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import rabbitmqConsumer from "../../app/lib/rabbitmqConsumer.js";
import prismaGlobal from "../../app/lib/prisma.js";

// rabbitmq.js se conecta al importarse: cerrar conexiones para que el proceso termine
after(async () => {
  await rabbitmq.close().catch(() => {});
  await rabbitmqConsumer.close?.().catch(() => {});
  await prismaGlobal.$disconnect().catch(() => {});
});

// ---------------------------------------------------------------------------
// Datos de prueba
// ---------------------------------------------------------------------------

const MADRID = { lat: 40.4168, lng: -3.7038 };
const ENT_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

function platformEvent(overrides = {}) {
  return {
    id: "pe-1",
    kind: "platform_event",
    name: "Festival de Jazz",
    startDate: new Date("2027-06-12T18:30:00Z"),
    city: null,
    lat: MADRID.lat,
    lng: MADRID.lng,
    tags: [
      { id: 7, name: "Música" },
      { id: 9, name: "Cultura" },
    ],
    companyId: COMPANY_ID,
    enterpriseId: null,
    organizerName: "Live Nation",
    status: null,
    ...overrides,
  };
}

function zoneAlert(userId, center, radius_km, label) {
  const payload = EventAlertFactory.createPayload({
    type: "ZONE",
    lat: center.lat,
    lng: center.lng,
    radius_km,
    label,
  });
  return { user_id: userId, ...payload };
}

/**
 * Prisma falso mínimo: cada método se puede sobrescribir por test.
 */
function fakePrisma({
  alerts = [],
  members = [],
  optOuts = [],
  platformEvents = {},
  serviceEvents = {},
  dispatches = new Set(),
} = {}) {
  const calls = { alertWhere: null, dispatchCreates: 0, dispatchDeletes: 0 };
  const client = {
    calls,
    eventAlert: {
      findMany: async ({ where }) => {
        calls.alertWhere = where;
        return alerts;
      },
    },
    enterpriseMember: {
      findMany: async () => members.map((user_id) => ({ user_id })),
    },
    userPreference: {
      findMany: async () => optOuts.map((user_id) => ({ user_id })),
    },
    platformEvent: {
      findUnique: async ({ where }) => platformEvents[where.id] ?? null,
    },
    serviceEvent: {
      findUnique: async ({ where }) => serviceEvents[where.id] ?? null,
    },
    eventAlertDispatch: {
      create: async ({ data }) => {
        calls.dispatchCreates += 1;
        if (dispatches.has(data.event_id)) {
          const err = new Error("Unique constraint failed");
          err.code = "P2002";
          throw err;
        }
        dispatches.add(data.event_id);
        return data;
      },
      delete: async ({ where }) => {
        calls.dispatchDeletes += 1;
        dispatches.delete(where.event_id);
      },
      update: async () => ({}),
    },
  };
  return client;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

describe("EventAlertFactory", () => {
  it("construye una alerta TAG limpia", () => {
    const p = EventAlertFactory.createPayload({ type: "TAG", tag_id: 7 });
    assert.equal(p.type, "TAG");
    assert.equal(p.tag_id, 7);
    assert.equal(p.organizer_id, null);
    assert.equal(p.min_lat, null);
  });

  it("construye una alerta ZONE con bounding box que contiene el centro", () => {
    const p = EventAlertFactory.createPayload({
      type: "ZONE",
      ...MADRID,
      radius_km: 20,
      label: "  Madrid  ",
    });
    assert.equal(p.label, "Madrid");
    assert.ok(p.min_lat < MADRID.lat && p.max_lat > MADRID.lat);
    assert.ok(p.min_lng < MADRID.lng && p.max_lng > MADRID.lng);
    // ~20 km ≈ 0.18º de latitud
    assert.ok(Math.abs(p.max_lat - p.min_lat - 0.36) < 0.01);
  });

  it("rechaza tipos y valores inválidos", () => {
    assert.throws(() => EventAlertFactory.createPayload({ type: "X" }), /Tipo de alerta inválido/);
    assert.throws(() => EventAlertFactory.createPayload({ type: "TAG", tag_id: -1 }));
    assert.throws(() =>
      EventAlertFactory.createPayload({ type: "ZONE", lat: 100, lng: 0, radius_km: 10 }),
    );
    assert.throws(() =>
      EventAlertFactory.createPayload({ type: "ZONE", ...MADRID, radius_km: 9999 }),
    );
    assert.throws(() => EventAlertFactory.createPayload({ type: "ORGANIZER", organizer_id: " " }));
  });
});

// ---------------------------------------------------------------------------
// Matcher
// ---------------------------------------------------------------------------

describe("EventAlertsMatcher", () => {
  it("construye un único OR con los criterios del evento", () => {
    const filters = buildAlertOrFilters(platformEvent());
    assert.deepEqual(
      filters.map((f) => f.type),
      ["TAG", "ORGANIZER", "ZONE"],
    );
    assert.deepEqual(filters[0].tag_id, { in: [7, 9] });
    assert.deepEqual(filters[1].organizer_id, { in: [COMPANY_ID] });
    assert.deepEqual(filters[2].min_lat, { lte: MADRID.lat });

    const noCriteria = buildAlertOrFilters(
      platformEvent({ tags: [], companyId: null, lat: null, lng: null }),
    );
    assert.deepEqual(noCriteria, []);
  });

  it("descarta alertas ZONE dentro del bbox pero fuera del radio exacto", () => {
    // Centro desplazado en diagonal: el evento cae en la esquina del bbox
    const corner = { lat: MADRID.lat + 0.17, lng: MADRID.lng + 0.22 };
    const alert = zoneAlert("u", corner, 20, "Norte");
    assert.ok(alert.min_lat <= MADRID.lat && alert.min_lng <= MADRID.lng);
    assert.equal(resolveAlertMatch(alert, platformEvent()), null);

    const inside = zoneAlert("u", MADRID, 20, "Madrid");
    assert.deepEqual(resolveAlertMatch(inside, platformEvent()), {
      reason: "zone",
      detail: "Madrid",
    });
  });

  it("calcula destinatarios: deduplica por prioridad, respeta opt-out y excluye al creador", async () => {
    const prisma = fakePrisma({
      alerts: [
        { user_id: "u-tag", type: "TAG", tag_id: 7 },
        { user_id: "u-both", type: "TAG", tag_id: 9 },
        { user_id: "u-both", type: "ORGANIZER", organizer_id: COMPANY_ID },
        zoneAlert("u-zone", MADRID, 10, "Madrid"),
        zoneAlert("u-far", { lat: 41.39, lng: 2.17 }, 5, "Barcelona"),
        { user_id: "creator", type: "TAG", tag_id: 7 },
        { user_id: "u-emp", type: "TAG", tag_id: 7 },
      ],
      members: ["u-emp", "u-optout", "creator"],
      optOuts: ["u-optout"],
    });

    const recipients = await findRecipients(
      platformEvent({ enterpriseId: ENT_ID, organizerName: "ACME" }),
      { excludeUserId: "creator", prismaClient: prisma },
    );

    assert.deepEqual(Object.fromEntries(recipients), {
      "u-emp": { reason: "enterprise", detail: "ACME" },
      "u-tag": { reason: "tag", detail: "Música" },
      "u-both": { reason: "organizer", detail: "ACME" },
      "u-zone": { reason: "zone", detail: "Madrid" },
    });
    assert.equal(prisma.calls.alertWhere.active, true);
  });

  it("agrupa por motivo de forma determinista y trocea en bloques", () => {
    const recipients = new Map([
      ["b", { reason: "tag", detail: "Música" }],
      ["a", { reason: "tag", detail: "Música" }],
      ["c", { reason: "enterprise", detail: "ACME" }],
    ]);
    const groups = groupByReason(recipients);
    assert.deepEqual(
      groups.map((g) => [g.reason, g.userIds]),
      [
        ["enterprise", ["c"]],
        ["tag", ["a", "b"]],
      ],
    );
    assert.deepEqual(chunkUserIds(["1", "2", "3", "4", "5"], 2), [
      ["1", "2"],
      ["3", "4"],
      ["5"],
    ]);
  });

  it("construye el payload con texto por motivo e idempotencyKey estable", () => {
    const data = buildEventAlertMatchedData(
      platformEvent(),
      { reason: "tag", detail: "Música" },
      2,
      ["u1"],
      1,
    );
    assert.equal(data.idempotencyKey, "event.alert.matched:pe-1:tag:2:chunk:1");
    assert.equal(data.reasonText, "Nuevo evento de Música");
    assert.equal(data.date, "12/06/2027");
    assert.equal(data.time, "20:30"); // Europe/Madrid (CEST)
    assert.equal(data.priority, "normal");

    const fallback = buildBatchFallbackPayload(data);
    assert.equal(fallback.type, "event_alert_matched");
    assert.deepEqual(fallback.userIds, ["u1"]);
    assert.equal(fallback.sharedData.eventName, "Festival de Jazz");
    assert.equal(fallback.sharedData.userIds, undefined);
  });

  it("publica en RabbitMQ y usa el fallback HTTP solo para los bloques que fallan", async () => {
    const prisma = fakePrisma({
      alerts: [
        { user_id: "u1", type: "TAG", tag_id: 7 },
        { user_id: "u2", type: "TAG", tag_id: 7 },
        { user_id: "u3", type: "TAG", tag_id: 7 },
      ],
    });
    const published = [];
    const httpCalls = [];
    let n = 0;

    const result = await processEventAlertMatches(platformEvent(), {
      prismaClient: prisma,
      maxBatchRecipients: 2,
      publish: async (data) => {
        n += 1;
        if (n === 2) return false; // segundo bloque: RabbitMQ no acepta
        published.push(data);
        return true;
      },
      sendBatchHttp: async (payload) => {
        httpCalls.push(payload);
        return { ok: true };
      },
    });

    assert.equal(result.matchedCount, 3);
    assert.equal(result.chunksPublished, 2);
    assert.equal(result.fallbacks, 1);
    assert.equal(result.failures, 0);
    assert.deepEqual(published[0].userIds, ["u1", "u2"]);
    assert.deepEqual(httpCalls[0].userIds, ["u3"]);
  });

  it("no publica nada si no hay destinatarios", async () => {
    let publishCalls = 0;
    const result = await processEventAlertMatches(platformEvent(), {
      prismaClient: fakePrisma(),
      publish: async () => {
        publishCalls += 1;
        return true;
      },
    });
    assert.equal(result.matchedCount, 0);
    assert.equal(publishCalls, 0);
  });
});

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

describe("EventAlertsListener", () => {
  const dbPlatformEvent = {
    id: "pe-1",
    name: "Festival de Jazz",
    start_date: new Date("2027-06-12T18:30:00Z"),
    latitude: MADRID.lat,
    longitude: MADRID.lng,
    company_id: COMPANY_ID,
    enterprise_id: null,
    company: { id: COMPANY_ID, name: "Live Nation" },
    enterprise: null,
    tags: [{ tag: { id: 7, name: "Música" } }],
  };

  const dbServiceEvent = (status) => ({
    id: "se-1",
    title: "Kick-off anual",
    start_at: new Date("2027-02-01T09:00:00Z"),
    city: "Madrid",
    latitude: null,
    longitude: null,
    status,
    enterprise_id: ENT_ID,
    enterprise: { id: ENT_ID, name: "ACME" },
  });

  it("traduce los mensajes de RabbitMQ a referencias de evento", () => {
    assert.deepEqual(
      messageToEventRef("platform_event.created", {
        data: { event_id: "pe-1", created_by: "u9" },
      }),
      { kind: "platform_event", eventId: "pe-1", excludeUserId: "u9" },
    );
    assert.deepEqual(
      messageToEventRef("enterprise_service_event.created", {
        data: { service_event_id: "se-1" },
      }),
      { kind: "service_event", eventId: "se-1" },
    );
    assert.equal(
      messageToEventRef("enterprise_service_event.updated", {
        data: { service_event_id: "se-1", title: "Nuevo título" },
      }),
      null,
    );
    assert.deepEqual(
      messageToEventRef("enterprise_service_event.updated", {
        data: { service_event_id: "se-1", status: "approved" },
      }),
      { kind: "service_event", eventId: "se-1" },
    );
  });

  it("avisa una sola vez aunque el mensaje se reentregue", async () => {
    const prisma = fakePrisma({
      platformEvents: { "pe-1": dbPlatformEvent },
      alerts: [{ user_id: "u1", type: "TAG", tag_id: 7 }],
    });
    let publishCalls = 0;
    const deps = {
      prismaClient: prisma,
      publish: async () => {
        publishCalls += 1;
        return true;
      },
    };

    const first = await handleEventPublished({ kind: "platform_event", eventId: "pe-1" }, deps);
    const second = await handleEventPublished({ kind: "platform_event", eventId: "pe-1" }, deps);

    assert.equal(first.skipped, false);
    assert.equal(first.matchedCount, 1);
    assert.deepEqual(second, { skipped: true, reason: "already_dispatched" });
    assert.equal(publishCalls, 1);
  });

  it("no avisa de borradores y sí cuando pasan a publicados", async () => {
    const serviceEvents = { "se-1": dbServiceEvent("draft") };
    const prisma = fakePrisma({ serviceEvents, members: ["emp-1"] });
    const deps = { prismaClient: prisma, publish: async () => true };

    const draft = await handleEventPublished({ kind: "service_event", eventId: "se-1" }, deps);
    assert.deepEqual(draft, { skipped: true, reason: "not_visible" });
    assert.equal(prisma.calls.dispatchCreates, 0);

    serviceEvents["se-1"] = dbServiceEvent("requested");
    const published = await handleEventPublished({ kind: "service_event", eventId: "se-1" }, deps);
    assert.equal(published.matchedCount, 1);
    assert.equal(published.payloads[0].reasonText, "Tu empresa ha publicado un evento");
    assert.equal(published.payloads[0].priority, "high");
  });

  it("omite eventos inexistentes sin reservar ni lanzar error", async () => {
    const prisma = fakePrisma();
    const result = await handleEventPublished(
      { kind: "platform_event", eventId: "nope" },
      { prismaClient: prisma },
    );
    assert.deepEqual(result, { skipped: true, reason: "not_found" });
    assert.equal(prisma.calls.dispatchCreates, 0);
  });

  it("libera la reserva y lanza error si no se entrega ningún bloque", async () => {
    const dispatches = new Set();
    const prisma = fakePrisma({
      platformEvents: { "pe-1": dbPlatformEvent },
      alerts: [{ user_id: "u1", type: "TAG", tag_id: 7 }],
      dispatches,
    });

    await assert.rejects(
      handleEventPublished(
        { kind: "platform_event", eventId: "pe-1" },
        {
          prismaClient: prisma,
          publish: async () => false,
          sendBatchHttp: async () => null,
        },
      ),
      /No se pudo entregar/,
    );
    assert.equal(dispatches.has("pe-1"), false);
  });
});

// ---------------------------------------------------------------------------
// Servicio CRUD
// ---------------------------------------------------------------------------

describe("EventAlertsService", () => {
  function crudPrisma({ count = 0, duplicate = null, tag = { name: "Música" } } = {}) {
    const created = [];
    return {
      created,
      eventAlert: {
        count: async () => count,
        findFirst: async () => duplicate,
        create: async ({ data }) => {
          const row = { id: "a-1", active: true, created_at: new Date(), tag, ...data };
          created.push(row);
          return row;
        },
        update: async ({ data }) => ({ ...duplicate, ...data }),
      },
      tag: { findUnique: async () => tag },
    };
  }

  it("crea una alerta TAG usando el nombre del tag como etiqueta", async () => {
    const prisma = crudPrisma();
    const { alert, created } = await EventAlertsService.createUserAlert(
      "u1",
      { type: "TAG", tag_id: 7 },
      prisma,
    );
    assert.equal(created, true);
    assert.equal(alert.label, "Música");
    assert.equal(alert.tag_name, "Música");
    assert.equal(alert.min_lat, undefined); // columnas internas no se exponen
  });

  it("es idempotente ante duplicados y reactiva la alerta", async () => {
    const duplicate = { id: "a-1", type: "TAG", tag_id: 7, active: false, user_id: "u1" };
    const { alert, created } = await EventAlertsService.createUserAlert(
      "u1",
      { type: "TAG", tag_id: 7 },
      crudPrisma({ duplicate }),
    );
    assert.equal(created, false);
    assert.equal(alert.active, true);
  });

  it("respeta el límite de alertas por usuario y valida que el tag exista", async () => {
    await assert.rejects(
      EventAlertsService.createUserAlert(
        "u1",
        { type: "TAG", tag_id: 7 },
        crudPrisma({ count: MAX_ALERTS_PER_USER }),
      ),
      (err) => err.errorCode === "EVENT_ALERT_LIMIT_REACHED",
    );
    await assert.rejects(
      EventAlertsService.createUserAlert(
        "u1",
        { type: "TAG", tag_id: 7 },
        crudPrisma({ tag: null }),
      ),
      (err) => err.statusCode === 404,
    );
  });
});

// ---------------------------------------------------------------------------
// Esquemas de la API
// ---------------------------------------------------------------------------

describe("schemas/eventAlerts", () => {
  it("valida cada tipo de alerta", () => {
    assert.ok(createEventAlertSchema.safeParse({ type: "TAG", tag_id: 3 }).success);
    assert.ok(
      createEventAlertSchema.safeParse({ type: "ORGANIZER", organizer_id: ENT_ID }).success,
    );
    assert.ok(
      createEventAlertSchema.safeParse({ type: "ZONE", ...MADRID, radius_km: 25 }).success,
    );
  });

  it("rechaza payloads incompletos o fuera de rango", () => {
    assert.equal(createEventAlertSchema.safeParse({ type: "TAG" }).success, false);
    assert.equal(
      createEventAlertSchema.safeParse({ type: "ORGANIZER", organizer_id: "x" }).success,
      false,
    );
    assert.equal(
      createEventAlertSchema.safeParse({ type: "ZONE", ...MADRID, radius_km: 0 }).success,
      false,
    );
    assert.equal(createEventAlertSchema.safeParse({ type: "OTRO" }).success, false);
    assert.equal(setEventAlertActiveSchema.safeParse({ active: "yes" }).success, false);
  });
});
