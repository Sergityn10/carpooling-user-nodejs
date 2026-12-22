import { describe, test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import prisma from "../../app/lib/prisma.js";
import rabbitmq from "../../app/lib/rabbitmq.js";
import {
  normalizeEmbedOrigins,
  buildFrameAncestors,
  buildEmbedInfo,
  buildInternalEmbedPayload,
  isValidEmbedToken,
  generateEmbedToken,
} from "../../app/services/eventEmbedService.js";
import { requireInternalService } from "../../app/middlewares/internalServiceAuth.js";
import { methods as internalEmbed } from "../../app/controllers/internal_embed.js";
import { methods as embedCtrl } from "../../app/controllers/enterprise_service_event_embed.js";
import { methods as serviceEvents } from "../../app/controllers/enterprise_service_events.js";
import { eventBus } from "../../app/services/eventBus.js";

const BASE_EVENT = {
  id: "11111111-aaaa-bbbb-cccc-000000000001",
  enterprise_id: "ent-edennia",
  title: "Boda Ana y Luis",
  start_at: new Date("2027-06-12T16:00:00Z"),
  end_at: null,
  status: "approved",
  visibility: "PRIVATE",
  venue_name: "Finca Edennia",
  address_line1: "Camino de la Finca s/n",
  city: "Mora",
  latitude: "39.6800000",
  longitude: "-3.7700000",
  slug: "boda-ana-y-luis-2027",
  share_token: "tok_privado_super_secreto_000000001",
  join_code: "K7Q2M9XA",
  contact_email: "novios@example.com",
  notes: "notas internas",
  embed_enabled: true,
  embed_token: "embedTokenDePrueba000001",
  embed_allowed_origins: "https://boda-ana-y-luis.com",
  enterprise: { name: "Edennia" },
};

function mockRes() {
  const r = { statusCode: null, body: null };
  r.status = (c) => {
    r.statusCode = c;
    return r;
  };
  r.send = (b) => {
    r.body = b;
    return r;
  };
  r.json = r.send;
  return r;
}

describe("Widget embebible: orígenes permitidos", () => {
  test("normaliza dominios escritos de cualquier forma", () => {
    const { origins, invalid } = normalizeEmbedOrigins(
      "miboda.com, https://www.Festival.es/entradas  http://localhost:8080",
    );
    assert.deepEqual(origins, [
      "https://miboda.com",
      "https://www.festival.es",
      "http://localhost:8080",
    ]);
    assert.deepEqual(invalid, []);
  });

  test("rechaza http (salvo localhost), comodines y basura", () => {
    const { origins, invalid } = normalizeEmbedOrigins([
      "http://miboda.com",
      "*.miboda.com",
      "javascript:alert(1)",
      "no es una web",
      "https://user:pass@miboda.com",
    ]);
    assert.deepEqual(origins, []);
    assert.equal(invalid.length, 5);
  });

  test("elimina duplicados", () => {
    const { origins } = normalizeEmbedOrigins(["miboda.com", "https://miboda.com/"]);
    assert.deepEqual(origins, ["https://miboda.com"]);
  });

  test("frame-ancestors incluye la variante con y sin www", () => {
    assert.deepEqual(buildFrameAncestors(["https://miboda.com"]), [
      "https://miboda.com",
      "https://www.miboda.com",
    ]);
    assert.deepEqual(buildFrameAncestors(["https://www.miboda.com"]), [
      "https://www.miboda.com",
      "https://miboda.com",
    ]);
    // Subdominios distintos de www: tal cual
    assert.deepEqual(buildFrameAncestors(["https://eventos.edennia.es"]), [
      "https://eventos.edennia.es",
    ]);
  });

  test("la clave del widget es aleatoria y con formato válido", () => {
    const a = generateEmbedToken();
    const b = generateEmbedToken();
    assert.notEqual(a, b);
    assert.ok(isValidEmbedToken(a));
    assert.equal(isValidEmbedToken("corto"), false);
    assert.equal(isValidEmbedToken("../../etc/passwd-aaaaaaaaaa"), false);
  });
});

describe("Widget embebible: datos que se devuelven", () => {
  test("buildEmbedInfo: activo solo con clave, activado y dominio", () => {
    const info = buildEmbedInfo(BASE_EVENT, { website: "www.edennia.es" });
    assert.equal(info.active, true);
    assert.deepEqual(info.allowed_origins, ["https://boda-ana-y-luis.com"]);
    assert.equal(info.suggested_origin, "https://www.edennia.es");

    assert.equal(buildEmbedInfo({ ...BASE_EVENT, embed_allowed_origins: null }).active, false);
    assert.equal(buildEmbedInfo({ ...BASE_EVENT, embed_enabled: false }).active, false);
  });

  test("payload interno: sin datos sensibles; el enlace privado solo como ruta de unión", async () => {
    const payload = await buildInternalEmbedPayload(BASE_EVENT);
    const json = JSON.stringify(payload.event);
    for (const secreto of ["tok_privado", "K7Q2M9XA", "novios@example.com", "notas internas"]) {
      assert.ok(!json.includes(secreto), `no debe incluir ${secreto}`);
    }
    assert.equal(payload.links.join_path, `/e/${BASE_EVENT.share_token}`);
    assert.equal(payload.event.latitude, 39.68);
    assert.equal(payload.event.organizer, "Edennia");
    assert.deepEqual(payload.frame_ancestors, [
      "https://boda-ana-y-luis.com",
      "https://www.boda-ana-y-luis.com",
    ]);
  });

  test("payload interno de un evento público: sin ruta de unión", async () => {
    const payload = await buildInternalEmbedPayload({ ...BASE_EVENT, visibility: "PUBLIC" });
    assert.equal(payload.links.join_path, null);
    assert.equal(payload.links.event_path, `/events/${BASE_EVENT.id}`);
  });
});

describe("Widget embebible: clave interna", () => {
  const original = process.env.INTERNAL_SERVICE_API_KEY;
  afterEach(() => {
    process.env.INTERNAL_SERVICE_API_KEY = original;
  });

  test("sin clave configurada responde 503", () => {
    process.env.INTERNAL_SERVICE_API_KEY = "";
    const res = mockRes();
    let nextCalled = false;
    requireInternalService({ headers: { "x-service-api-key": "x" } }, res, () => {
      nextCalled = true;
    });
    assert.equal(res.statusCode, 503);
    assert.equal(nextCalled, false);
  });

  test("clave incorrecta 401, correcta pasa", () => {
    process.env.INTERNAL_SERVICE_API_KEY = "clave-buena";
    const bad = mockRes();
    requireInternalService({ headers: { "x-service-api-key": "clave-mala" } }, bad, () => {});
    assert.equal(bad.statusCode, 401);

    let ok = false;
    requireInternalService({ headers: { "x-service-api-key": "clave-buena" } }, mockRes(), () => {
      ok = true;
    });
    assert.equal(ok, true);
  });
});

describe("Widget embebible: controladores", () => {
  const orig = {};
  let updates;

  beforeEach(() => {
    orig.findUnique = prisma.serviceEvent.findUnique;
    orig.findFirst = prisma.serviceEvent.findFirst;
    orig.update = prisma.serviceEvent.update;
    orig.entFindUnique = prisma.enterprise.findUnique;
    updates = [];
    prisma.serviceEvent.update = async ({ where, data }) => {
      updates.push(data);
      return { ...BASE_EVENT, id: where.id, ...data };
    };
    prisma.enterprise.findUnique = async () => ({ website: "edennia.es" });
  });

  afterEach(() => {
    prisma.serviceEvent.findUnique = orig.findUnique;
    prisma.serviceEvent.findFirst = orig.findFirst;
    prisma.serviceEvent.update = orig.update;
    prisma.enterprise.findUnique = orig.entFindUnique;
  });

  test("interno: 404 si el widget está desactivado o sin dominios", async () => {
    for (const variante of [
      { embed_enabled: false },
      { embed_allowed_origins: null },
    ]) {
      prisma.serviceEvent.findUnique = async () => ({ ...BASE_EVENT, ...variante });
      const res = mockRes();
      await internalEmbed.getEmbedEvent({ params: { token: BASE_EVENT.embed_token } }, res);
      assert.equal(res.statusCode, 404);
    }
  });

  test("interno: 404 sin consultar la BD si la clave tiene formato inválido", async () => {
    let consultado = false;
    prisma.serviceEvent.findUnique = async () => {
      consultado = true;
      return BASE_EVENT;
    };
    const res = mockRes();
    await internalEmbed.getEmbedEvent({ params: { token: "x" } }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(consultado, false);
  });

  test("interno: 200 con evento activo", async () => {
    prisma.serviceEvent.findUnique = async () => BASE_EVENT;
    const res = mockRes();
    await internalEmbed.getEmbedEvent({ params: { token: BASE_EVENT.embed_token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.event.id, BASE_EVENT.id);
  });

  test("organización: no se puede activar sin dominio", async () => {
    prisma.serviceEvent.findFirst = async () => ({
      ...BASE_EVENT,
      embed_enabled: false,
      embed_allowed_origins: null,
    });
    const res = mockRes();
    await embedCtrl.updateEmbed(
      { params: { id: BASE_EVENT.id }, enterprise: { id: "ent-edennia" }, body: { enabled: true } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "EMBED_ORIGIN_REQUIRED");
    assert.equal(updates.length, 0);
  });

  test("organización: dominio no válido → 400", async () => {
    prisma.serviceEvent.findFirst = async () => BASE_EVENT;
    const res = mockRes();
    await embedCtrl.updateEmbed(
      {
        params: { id: BASE_EVENT.id },
        enterprise: { id: "ent-edennia" },
        body: { enabled: true, allowed_origins: "http://miboda.com" },
      },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "EMBED_INVALID_ORIGIN");
  });

  test("organización: activa y guarda dominios normalizados", async () => {
    prisma.serviceEvent.findFirst = async () => ({
      ...BASE_EVENT,
      embed_enabled: false,
      embed_allowed_origins: null,
    });
    const res = mockRes();
    await embedCtrl.updateEmbed(
      {
        params: { id: BASE_EVENT.id },
        enterprise: { id: "ent-edennia" },
        body: { enabled: true, allowed_origins: "www.MiBoda.com/invitados" },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(updates[0], {
      embed_allowed_origins: "https://www.miboda.com",
      embed_enabled: true,
    });
    assert.equal(res.body.embed.active, true);
  });

  test("organización: otra organización no puede tocar el evento", async () => {
    prisma.serviceEvent.findFirst = async ({ where }) =>
      where.enterprise_id === "ent-edennia" ? BASE_EVENT : null;
    const res = mockRes();
    await embedCtrl.regenerateEmbed(
      { params: { id: BASE_EVENT.id }, enterprise: { id: "ent-otra" } },
      res,
    );
    assert.equal(res.statusCode, 404);
    assert.equal(updates.length, 0);
  });

  test("organización: regenerar cambia la clave", async () => {
    prisma.serviceEvent.findFirst = async () => BASE_EVENT;
    const res = mockRes();
    await embedCtrl.regenerateEmbed(
      { params: { id: BASE_EVENT.id }, enterprise: { id: "ent-edennia" } },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.ok(isValidEmbedToken(updates[0].embed_token));
    assert.notEqual(res.body.embed.token, BASE_EVENT.embed_token);
  });
});

describe("Widget embebible: al crear el evento", () => {
  const orig = {};
  let createdData;

  beforeEach(() => {
    orig.entFindUnique = prisma.enterprise.findUnique;
    orig.seFindUnique = prisma.serviceEvent.findUnique;
    orig.seCreate = prisma.serviceEvent.create;
    orig.busCreated = eventBus.enterpriseServiceEventCreated;
    createdData = null;
    prisma.enterprise.findUnique = async () => ({ id: "ent-edennia" });
    prisma.serviceEvent.findUnique = async () => null; // slug/código libres
    prisma.serviceEvent.create = async ({ data }) => {
      createdData = data;
      return { id: "nuevo-1", created_at: new Date(), ...data };
    };
    eventBus.enterpriseServiceEventCreated = async () => {};
  });

  afterEach(() => {
    prisma.enterprise.findUnique = orig.entFindUnique;
    prisma.serviceEvent.findUnique = orig.seFindUnique;
    prisma.serviceEvent.create = orig.seCreate;
    eventBus.enterpriseServiceEventCreated = orig.busCreated;
  });

  const baseBody = {
    name: "Festival Luna Verde",
    location: "Camino de los Olivos s/n, Mora",
    startDate: "2027-06-12T18:00",
    latitude: 39.68,
    longitude: -3.77,
    city: "Mora",
  };
  const req = (body) => ({
    enterprise: { id: "ent-edennia", email: "org@example.com" },
    body,
  });

  test("con web del evento: el widget queda activado", async () => {
    const res = mockRes();
    await serviceEvents.create(req({ ...baseBody, embedOrigins: "www.festival.es" }), res);
    assert.equal(res.statusCode, 201);
    assert.equal(createdData.embed_enabled, true);
    assert.equal(createdData.embed_allowed_origins, "https://www.festival.es");
    assert.ok(isValidEmbedToken(createdData.embed_token));
    assert.equal(res.body.service_event.embed.active, true);
  });

  test("sin web: se crea con clave pero desactivado", async () => {
    const res = mockRes();
    await serviceEvents.create(req(baseBody), res);
    assert.equal(res.statusCode, 201);
    assert.equal(createdData.embed_enabled, false);
    assert.equal(createdData.embed_allowed_origins, null);
    assert.ok(isValidEmbedToken(createdData.embed_token));
    assert.equal(res.body.service_event.embed.active, false);
  });

  test("web no válida: 400 y no se crea el evento", async () => {
    const res = mockRes();
    await serviceEvents.create(req({ ...baseBody, embedOrigins: "http://festival.es" }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "EMBED_INVALID_ORIGIN");
    assert.equal(createdData, null);
  });
});

after(async () => {
  await rabbitmq.close().catch(() => {});
  await prisma.$disconnect().catch(() => {});
});
