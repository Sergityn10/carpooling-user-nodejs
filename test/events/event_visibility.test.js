import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../../app/lib/prisma.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import { methods as events } from "../../app/controllers/events.js";
import { methods as serviceEvents } from "../../app/controllers/enterprise_service_events.js";
import { eventBus } from "../../app/services/eventBus.js";
import {
  slugify,
  generateShareToken,
  buildShareInfo,
  canAccessServiceEvent,
  findServiceEventByLinkKey,
  generateJoinCode,
  normalizeJoinCode,
  formatJoinCode,
} from "../../app/services/eventVisibilityService.js";
import { mapServiceEventToStandardEvent } from "../../app/adapters/serviceEventAdapter.js";

const PRIVATE_EVENT = {
  id: "11111111-aaaa-bbbb-cccc-000000000001",
  enterprise_id: "ent-edennia",
  title: "Boda Ana y Luis",
  start_at: new Date("2027-06-12T16:00:00Z"),
  end_at: new Date("2027-06-13T04:00:00Z"),
  status: "requested",
  visibility: "PRIVATE",
  slug: "boda-ana-y-luis-2027",
  share_token: "tok_privado_super_secreto_000000001",
  join_code: "K7Q2M9XA",
  city: "Mora",
  latitude: 39.68,
  longitude: -3.77,
  enterprise: { id: "ent-edennia", name: "Edennia" },
};

const PUBLIC_EVENT = {
  ...PRIVATE_EVENT,
  id: "22222222-aaaa-bbbb-cccc-000000000002",
  title: "Punarvasu Gathering",
  visibility: "PUBLIC",
  slug: "punarvasu-gathering-2027",
  share_token: "tok_publico_000000000000000000002",
  join_code: "B4C5D6EF",
};

/** Ejecuta un handler envuelto en catchAsync y captura respuesta o error. */
async function run(handler, req) {
  const result = { statusCode: null, body: null, error: null };
  const res = {
    status(code) {
      result.statusCode = code;
      return res;
    },
    send(body) {
      result.body = body;
      return res;
    },
    json(body) {
      result.body = body;
      return res;
    },
  };
  await handler(req, res, (err) => {
    result.error = err || null;
  });
  // catchAsync no devuelve la promesa interna: se cede un ciclo para que termine
  await new Promise((r) => setImmediate(r));
  return result;
}

describe("eventVisibilityService", () => {
  test("slugify normaliza acentos, espacios y símbolos", () => {
    assert.equal(slugify("Boda de Ánxela & Íñigo!!"), "boda-de-anxela-inigo");
    assert.equal(slugify("   "), "");
  });

  test("generateShareToken produce tokens URL-safe de 32 caracteres y distintos", () => {
    const a = generateShareToken();
    const b = generateShareToken();
    assert.equal(a.length, 32);
    assert.match(a, /^[A-Za-z0-9_-]+$/);
    assert.notEqual(a, b);
  });

  test("buildShareInfo usa el token en privados y el slug en públicos", () => {
    assert.equal(buildShareInfo(PRIVATE_EVENT).share_path, `/e/${PRIVATE_EVENT.share_token}`);
    assert.equal(buildShareInfo(PUBLIC_EVENT).share_path, `/e/${PUBLIC_EVENT.slug}`);
  });

  test("generateJoinCode produce 8 caracteres sin ambiguos (0, O, 1, I, L)", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateJoinCode();
      assert.match(code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
    }
  });

  test("normalizeJoinCode y formatJoinCode", () => {
    assert.equal(normalizeJoinCode(" k7q2-m9xa "), "K7Q2M9XA");
    assert.equal(normalizeJoinCode("k7q2 m9xa"), "K7Q2M9XA");
    assert.equal(formatJoinCode("K7Q2M9XA"), "K7Q2-M9XA");
    assert.equal(formatJoinCode(null), null);
  });

  test("buildShareInfo incluye el código formateado", () => {
    assert.equal(buildShareInfo(PRIVATE_EVENT).join_code, "K7Q2-M9XA");
  });

  test("el adaptador público nunca expone share_token y oculta el slug de privados", () => {
    const priv = mapServiceEventToStandardEvent(PRIVATE_EVENT);
    const pub = mapServiceEventToStandardEvent(PUBLIC_EVENT);
    assert.equal(priv.share_token, undefined);
    assert.equal(pub.share_token, undefined);
    assert.equal(priv.join_code, undefined);
    assert.equal(pub.join_code, undefined);
    assert.equal(priv.slug, null);
    assert.equal(priv.visibility, "PRIVATE");
    assert.equal(pub.slug, PUBLIC_EVENT.slug);
  });
});

describe("Acceso a eventos privados", () => {
  const originals = {};

  beforeEach(() => {
    originals.seFindUnique = prisma.serviceEvent.findUnique;
    originals.seFindFirst = prisma.serviceEvent.findFirst;
    originals.seFindMany = prisma.serviceEvent.findMany;
    originals.seCount = prisma.serviceEvent.count;
    originals.seUpdateMany = prisma.serviceEvent.updateMany;
    originals.peFindUnique = prisma.platformEvent.findUnique;
    originals.peFindMany = prisma.platformEvent.findMany;
    originals.peCount = prisma.platformEvent.count;
    originals.sepFindUnique = prisma.serviceEventParticipant.findUnique;
    originals.sepFindMany = prisma.serviceEventParticipant.findMany;
    originals.sepCount = prisma.serviceEventParticipant.count;
    originals.sepCreate = prisma.serviceEventParticipant.create;
    originals.joined = eventBus.platformEventJoined;

    prisma.platformEvent.findUnique = async () => null;
    prisma.serviceEventParticipant.findUnique = async () => null;
    prisma.serviceEventParticipant.findMany = async () => [];
    prisma.serviceEventParticipant.count = async () => 3;
    eventBus.platformEventJoined = async () => {};
  });

  afterEach(() => {
    prisma.serviceEvent.findUnique = originals.seFindUnique;
    prisma.serviceEvent.findFirst = originals.seFindFirst;
    prisma.serviceEvent.findMany = originals.seFindMany;
    prisma.serviceEvent.count = originals.seCount;
    prisma.serviceEvent.updateMany = originals.seUpdateMany;
    prisma.platformEvent.findUnique = originals.peFindUnique;
    prisma.platformEvent.findMany = originals.peFindMany;
    prisma.platformEvent.count = originals.peCount;
    prisma.serviceEventParticipant.findUnique = originals.sepFindUnique;
    prisma.serviceEventParticipant.findMany = originals.sepFindMany;
    prisma.serviceEventParticipant.count = originals.sepCount;
    prisma.serviceEventParticipant.create = originals.sepCreate;
    eventBus.platformEventJoined = originals.joined;
  });

  after(async () => {
    await rabbitmq.close().catch(() => {});
    await prisma.$disconnect().catch(() => {});
  });

  test("canAccessServiceEvent: participante, dueño y admin sí; desconocido no", async () => {
    prisma.serviceEventParticipant.findUnique = async ({ where }) =>
      where.user_id_service_event_id.user_id === "usr-invitado" ? { user_id: "usr-invitado" } : null;

    assert.equal(await canAccessServiceEvent(PUBLIC_EVENT, {}), true);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, {}), false);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, { user: { id: "usr-otro" } }), false);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, { user: { id: "usr-invitado" } }), true);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, { enterprise: { id: "ent-edennia" } }), true);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, { enterprise: { id: "ent-otra" } }), false);
    assert.equal(await canAccessServiceEvent(PRIVATE_EVENT, { user: { id: "x", role: { name: "admin" } } }), true);
  });

  test("findServiceEventByLinkKey: un slug no abre un evento privado; el token sí", async () => {
    prisma.serviceEvent.findUnique = async ({ where }) => {
      if (where.share_token === PRIVATE_EVENT.share_token) return PRIVATE_EVENT;
      if (where.slug === PRIVATE_EVENT.slug) return PRIVATE_EVENT;
      if (where.slug === PUBLIC_EVENT.slug) return PUBLIC_EVENT;
      return null;
    };
    assert.equal(await findServiceEventByLinkKey(PRIVATE_EVENT.slug), null);
    assert.equal((await findServiceEventByLinkKey(PRIVATE_EVENT.share_token)).serviceEvent.id, PRIVATE_EVENT.id);
    assert.equal((await findServiceEventByLinkKey(PUBLIC_EVENT.slug)).serviceEvent.id, PUBLIC_EVENT.id);
    assert.equal(await findServiceEventByLinkKey("no-existe"), null);
  });

  test("findServiceEventByLinkKey resuelve el código corto con o sin guion y en minúsculas", async () => {
    const lookups = [];
    prisma.serviceEvent.findUnique = async ({ where }) => {
      lookups.push(where);
      return where.join_code === PRIVATE_EVENT.join_code ? PRIVATE_EVENT : null;
    };
    for (const input of ["K7Q2M9XA", "k7q2-m9xa", " K7Q2-M9XA "]) {
      const r = await findServiceEventByLinkKey(input);
      assert.equal(r?.serviceEvent.id, PRIVATE_EVENT.id, input);
      assert.equal(r.viaToken, true);
    }
    // Un código con caracteres fuera del alfabeto ni siquiera se consulta como código
    lookups.length = 0;
    await findServiceEventByLinkKey("O0O0-I1I1");
    assert.ok(lookups.every((w) => w.join_code === undefined));
  });

  test("joinEventByLink acepta el código corto de un evento privado", async () => {
    prisma.serviceEvent.findUnique = async ({ where }) =>
      where.join_code === PRIVATE_EVENT.join_code ? PRIVATE_EVENT : null;
    prisma.serviceEventParticipant.create = async ({ data }) => data;
    const r = await run(events.joinEventByLink, {
      params: { key: "k7q2-m9xa" },
      user: { id: "usr-invitado" },
    });
    assert.equal(r.error, null);
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.event_id, PRIVATE_EVENT.id);
  });

  test("getAllEvents solo consulta service_events públicos", async () => {
    let serviceWhere = null;
    prisma.platformEvent.findMany = async () => [];
    prisma.platformEvent.count = async () => 0;
    prisma.serviceEvent.findMany = async ({ where }) => {
      serviceWhere = where;
      return [];
    };
    prisma.serviceEvent.count = async () => 0;

    const r = await run(events.getAllEvents, { query: {} });
    assert.equal(r.statusCode, 200);
    assert.equal(serviceWhere.visibility, "PUBLIC");
  });

  test("getEventById de un evento privado responde 404 a un anónimo", async () => {
    prisma.serviceEvent.findUnique = async () => PRIVATE_EVENT;
    const r = await run(events.getEventById, { params: { id: PRIVATE_EVENT.id }, headers: {}, cookies: {} });
    assert.equal(r.error?.statusCode, 404);
  });

  test("getEventById de un evento privado funciona para un participante", async () => {
    prisma.serviceEvent.findUnique = async () => PRIVATE_EVENT;
    prisma.serviceEventParticipant.findUnique = async () => ({ user_id: "usr-invitado" });
    const r = await run(events.getEventById, {
      params: { id: PRIVATE_EVENT.id },
      user: { id: "usr-invitado" },
      headers: {},
      cookies: {},
    });
    assert.equal(r.error, null);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.event.id, PRIVATE_EVENT.id);
  });

  test("getEventByCode no resuelve eventos privados ni prefijos cortos", async () => {
    let lastWhere = null;
    prisma.serviceEvent.findFirst = async ({ where }) => {
      lastWhere = where;
      return PRIVATE_EVENT;
    };
    const r = await run(events.getEventByCode, {
      params: { code: "ORG-11111111" },
      user: { id: "usr-otro" },
    });
    assert.equal(r.error?.statusCode, 404);

    await run(events.getEventByCode, { params: { code: "1" }, user: { id: "usr-otro" } });
    assert.deepEqual(lastWhere.OR, [{ id: "1" }]);
  });

  test("joinEvent por id a un evento privado responde 404 si no se tiene acceso", async () => {
    prisma.serviceEvent.findUnique = async () => PRIVATE_EVENT;
    let created = false;
    prisma.serviceEventParticipant.create = async () => {
      created = true;
    };
    const r = await run(events.joinEvent, {
      params: { id: PRIVATE_EVENT.id },
      user: { id: "usr-otro" },
      headers: {},
    });
    assert.equal(r.error?.statusCode, 404);
    assert.equal(created, false);
  });

  test("getEventByLink con token privado devuelve el evento y requires_join para anónimos", async () => {
    prisma.serviceEvent.findUnique = async ({ where }) =>
      where.share_token === PRIVATE_EVENT.share_token ? PRIVATE_EVENT : null;
    const r = await run(events.getEventByLink, {
      params: { key: PRIVATE_EVENT.share_token },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.event.id, PRIVATE_EVENT.id);
    assert.equal(r.body.requires_join, true);
    assert.equal(r.body.event.total_participants, 3);
    assert.equal(r.body.event.share_token, undefined);
  });

  test("joinEventByLink une al usuario y es idempotente", async () => {
    prisma.serviceEvent.findUnique = async ({ where }) =>
      where.share_token === PRIVATE_EVENT.share_token ? PRIVATE_EVENT : null;
    let createdWith = null;
    prisma.serviceEventParticipant.create = async ({ data }) => {
      createdWith = data;
      return data;
    };

    const first = await run(events.joinEventByLink, {
      params: { key: PRIVATE_EVENT.share_token },
      user: { id: "usr-invitado" },
    });
    assert.equal(first.error, null);
    assert.equal(first.statusCode, 201);
    assert.deepEqual(createdWith, { user_id: "usr-invitado", service_event_id: PRIVATE_EVENT.id });

    prisma.serviceEventParticipant.findUnique = async () => ({ user_id: "usr-invitado" });
    const second = await run(events.joinEventByLink, {
      params: { key: PRIVATE_EVENT.share_token },
      user: { id: "usr-invitado" },
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.body.already_joined, true);
  });

  test("joinEventByLink con el slug de un evento privado responde 404", async () => {
    prisma.serviceEvent.findUnique = async ({ where }) =>
      where.slug === PRIVATE_EVENT.slug ? PRIVATE_EVENT : null;
    const r = await run(events.joinEventByLink, {
      params: { key: PRIVATE_EVENT.slug },
      user: { id: "usr-otro" },
    });
    assert.equal(r.error?.statusCode, 404);
  });

  test("regenerateShareLink cambia el token solo para la organización dueña", async () => {
    let updateArgs = null;
    prisma.serviceEvent.updateMany = async (args) => {
      updateArgs = args;
      return { count: 1 };
    };
    prisma.serviceEvent.findUnique = async () => null; // ningún código en uso
    prisma.serviceEvent.findFirst = async () => ({
      ...PRIVATE_EVENT,
      share_token: updateArgs.data.share_token,
      join_code: updateArgs.data.join_code,
    });

    const r = await run(serviceEvents.regenerateShareLink, {
      params: { id: PRIVATE_EVENT.id },
      enterprise: { id: "ent-edennia" },
    });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(updateArgs.where, { id: PRIVATE_EVENT.id, enterprise_id: "ent-edennia" });
    assert.notEqual(updateArgs.data.share_token, PRIVATE_EVENT.share_token);
    assert.notEqual(updateArgs.data.join_code, PRIVATE_EVENT.join_code);
    assert.match(updateArgs.data.join_code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
    assert.equal(r.body.share.share_path, `/e/${updateArgs.data.share_token}`);
    assert.equal(r.body.share.join_code, formatJoinCode(updateArgs.data.join_code));
  });
});
