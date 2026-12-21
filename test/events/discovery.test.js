import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import prisma from "../../app/lib/prisma.js";
import cacheService from "../../app/services/cacheService.js";
import { GeoPoint } from "../../app/utils/geoPoint.js";
import {
  scoreEvent,
  compareScored,
  getDiscoverFeed,
  setUserInterests,
  DISCOVERY_WEIGHTS as W,
} from "../../app/services/eventDiscoveryService.js";
import {
  discoverQuerySchema,
  trendingQuerySchema,
  updateInterestsSchema,
} from "../../app/schemas/discovery.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-10T10:00:00Z");

function baseCtx(overrides = {}) {
  return {
    enterpriseIds: new Set(),
    interestTagIds: new Set(),
    interestTagNames: new Set(),
    coworkersByEvent: new Map(),
    origin: null,
    radiusKm: 50,
    now: NOW,
    ...overrides,
  };
}

function event(overrides = {}) {
  return {
    id: "ev-1",
    start_date: new Date(NOW.getTime() + 60 * DAY).toISOString(),
    latitude: null,
    longitude: null,
    tags: [],
    enterprise_id: null,
    participants_count: 0,
    ...overrides,
  };
}

describe("eventDiscoveryService.scoreEvent", () => {
  it("un evento sin señales puntúa 0 y no tiene motivos", () => {
    const r = scoreEvent(event(), baseCtx());
    assert.equal(r.score, 0);
    assert.deepEqual(r.reasons, []);
    assert.equal(r.distance_km, null);
  });

  it("prioriza los eventos de la empresa del usuario", () => {
    const r = scoreEvent(
      event({ enterprise_id: "ent-1" }),
      baseCtx({ enterpriseIds: new Set(["ent-1"]) }),
    );
    assert.equal(r.score, W.MY_ENTERPRISE);
    assert.deepEqual(r.reasons, ["Tu empresa"]);
  });

  it("suma por cada tag de interés (por id o por nombre, p. ej. Corporativo)", () => {
    const ctx = baseCtx({
      interestTagIds: new Set([3]),
      interestTagNames: new Set(["música", "corporativo"]),
    });
    const r = scoreEvent(
      event({
        tags: [
          { tag: { id: 3, name: "Tecnología" } },
          { tag: { id: 0, name: "Corporativo" } },
          { tag: { id: 9, name: "Deporte" } },
        ],
      }),
      ctx,
    );
    assert.equal(r.score, W.PER_INTEREST_TAG * 2);
    assert.match(r.reasons[0], /Tecnología, Corporativo/);
  });

  it("limita la puntuación por compañeros apuntados", () => {
    const one = scoreEvent(
      event(),
      baseCtx({ coworkersByEvent: new Map([["ev-1", 1]]) }),
    );
    assert.equal(one.score, W.PER_COWORKER);
    assert.deepEqual(one.reasons, ["1 compañero va"]);

    const many = scoreEvent(
      event(),
      baseCtx({ coworkersByEvent: new Map([["ev-1", 40]]) }),
    );
    assert.equal(many.score, W.MAX_COWORKERS);
    assert.deepEqual(many.reasons, ["40 compañeros van"]);
  });

  it("la cercanía decrece con la distancia y no puntúa fuera del radio", () => {
    const origin = new GeoPoint(40.4168, -3.7038); // Madrid
    const near = scoreEvent(
      event({ latitude: 40.42, longitude: -3.70 }),
      baseCtx({ origin }),
    );
    const mid = scoreEvent(
      event({ latitude: 40.65, longitude: -3.70 }), // ~26 km
      baseCtx({ origin }),
    );
    const far = scoreEvent(
      event({ latitude: 41.39, longitude: 2.17 }), // Barcelona
      baseCtx({ origin }),
    );

    assert.ok(near.score > mid.score && mid.score > 0);
    assert.ok(near.score <= W.MAX_PROXIMITY);
    assert.ok(near.reasons.includes("Cerca de ti"));
    assert.equal(far.score, 0);
    assert.ok(far.distance_km > 400);
  });

  it("puntúa popularidad (acotada) y eventos próximos en el tiempo", () => {
    const soon = scoreEvent(
      event({ start_date: new Date(NOW.getTime() + 3 * DAY).toISOString() }),
      baseCtx(),
    );
    assert.equal(soon.score, W.SOON);
    assert.deepEqual(soon.reasons, ["Próximamente"]);

    const popular = scoreEvent(event({ participants_count: 5000 }), baseCtx());
    assert.equal(popular.score, W.MAX_POPULARITY);
    assert.ok(popular.reasons.includes("Popular"));
  });

  it("compareScored ordena por puntuación y luego por fecha", () => {
    const list = [
      { id: "a", score: 10, start_date: "2027-03-01" },
      { id: "b", score: 30, start_date: "2027-05-01" },
      { id: "c", score: 10, start_date: "2027-02-01" },
    ].sort(compareScored);
    assert.deepEqual(
      list.map((e) => e.id),
      ["b", "c", "a"],
    );
  });
});

describe("eventDiscoveryService.getDiscoverFeed (Prisma simulado)", () => {
  const originals = {};
  const patch = (model, method, fn) => {
    originals[`${model}.${method}`] ??= prisma[model][method];
    prisma[model][method] = fn;
  };
  const calls = { platformFindMany: 0, platformWhere: null };

  const future = (days) => new Date(Date.now() + days * DAY);

  before(() => {
    patch("userInterest", "findMany", async () => [
      { tag: { id: 7, name: "Música" } },
    ]);
    patch("enterpriseMember", "findMany", async ({ where }) =>
      where.user_id === "user-1"
        ? [{ enterprise_id: "ent-1" }]
        : [{ user_id: "coworker-1" }, { user_id: "coworker-2" }],
    );
    patch("eventParticipant", "findMany", async () => [{ event_id: "joined-1" }]);
    patch("serviceEventParticipant", "findMany", async () => []);
    patch("userPreference", "findUnique", async () => null);
    patch("platformEvent", "findMany", async ({ where }) => {
      calls.platformFindMany += 1;
      calls.platformWhere = where;
      return [
        {
          id: "pe-music",
          name: "Concierto",
          start_date: future(40),
          end_date: future(41),
          latitude: null,
          longitude: null,
          enterprise_id: null,
          tags: [{ tag: { id: 7, name: "Música" } }],
          _count: { participants: 0 },
        },
        {
          id: "pe-plain",
          name: "Feria",
          start_date: future(50),
          end_date: future(51),
          latitude: null,
          longitude: null,
          enterprise_id: null,
          tags: [],
          _count: { participants: 0 },
        },
      ];
    });
    patch("serviceEvent", "findMany", async () => [
      {
        id: "se-corp",
        enterprise_id: "ent-1",
        title: "Kick-off anual",
        start_at: future(60),
        end_at: future(60),
        city: "Madrid",
        enterprise: { id: "ent-1", name: "ACME" },
        _count: { participants: 2 },
      },
    ]);
    patch("eventParticipant", "groupBy", async () => []);
    patch("serviceEventParticipant", "groupBy", async () => [
      { service_event_id: "se-corp", _count: { _all: 2 } },
    ]);
  });

  beforeEach(async () => {
    await cacheService.clear();
    calls.platformFindMany = 0;
  });

  after(() => {
    for (const [key, fn] of Object.entries(originals)) {
      const [model, method] = key.split(".");
      prisma[model][method] = fn;
    }
  });

  it("ordena por relevancia, explica los motivos y excluye eventos ya unidos", async () => {
    const { events, pagination } = await getDiscoverFeed("user-1");

    assert.deepEqual(
      events.map((e) => e.id),
      ["se-corp", "pe-music", "pe-plain"],
    );
    assert.deepEqual(calls.platformWhere.id, { notIn: ["joined-1"] });

    const corp = events[0];
    assert.equal(corp.is_my_enterprise, true);
    assert.equal(corp.coworkers_going, 2);
    assert.ok(corp.reasons.includes("Tu empresa"));
    assert.ok(corp.reasons.includes("2 compañeros van"));

    assert.match(events[1].reasons[0], /Música/);
    assert.equal(pagination.total, 3);
    assert.equal(pagination.radius_km, 50);
  });

  it("scope=enterprise devuelve solo eventos de la empresa del usuario", async () => {
    const { events } = await getDiscoverFeed("user-1", { scope: "enterprise" });
    assert.deepEqual(
      events.map((e) => e.id),
      ["se-corp"],
    );
  });

  it("usa caché y la invalida al cambiar los intereses", async () => {
    await getDiscoverFeed("user-1");
    await getDiscoverFeed("user-1");
    assert.equal(calls.platformFindMany, 1);

    patch("tag", "count", async () => 1);
    const originalTx = prisma.$transaction;
    prisma.$transaction = async () => [];
    try {
      await setUserInterests("user-1", [7]);
    } finally {
      prisma.$transaction = originalTx;
    }

    await getDiscoverFeed("user-1");
    assert.equal(calls.platformFindMany, 2);
  });

  it("setUserInterests devuelve null si algún tag no existe", async () => {
    patch("tag", "count", async () => 1);
    const result = await setUserInterests("user-1", [7, 99]);
    assert.equal(result, null);
  });
});

describe("schemas/discovery", () => {
  it("discoverQuerySchema aplica valores por defecto y convierte tipos", () => {
    const r = discoverQuerySchema.safeParse({ lat: "40.4", lng: "-3.7" });
    assert.ok(r.success);
    assert.equal(r.data.lat, 40.4);
    assert.equal(r.data.page, 1);
    assert.equal(r.data.limit, 20);
    assert.equal(r.data.scope, "all");
  });

  it("discoverQuerySchema exige lat y lng juntos y valida rangos", () => {
    assert.equal(discoverQuerySchema.safeParse({ lat: "40" }).success, false);
    assert.equal(
      discoverQuerySchema.safeParse({ lat: "100", lng: "0" }).success,
      false,
    );
    assert.equal(
      discoverQuerySchema.safeParse({ scope: "otro" }).success,
      false,
    );
    assert.equal(discoverQuerySchema.safeParse({}).success, true);
  });

  it("trendingQuerySchema limita el número de resultados", () => {
    assert.equal(trendingQuerySchema.parse({}).limit, 10);
    assert.equal(trendingQuerySchema.safeParse({ limit: "500" }).success, false);
  });

  it("updateInterestsSchema valida la lista de tags", () => {
    assert.ok(updateInterestsSchema.safeParse({ tag_ids: [1, 2] }).success);
    assert.ok(updateInterestsSchema.safeParse({ tag_ids: [] }).success);
    assert.equal(
      updateInterestsSchema.safeParse({ tag_ids: ["a"] }).success,
      false,
    );
    assert.equal(
      updateInterestsSchema.safeParse({
        tag_ids: Array.from({ length: 21 }, (_, i) => i + 1),
      }).success,
      false,
    );
  });
});
