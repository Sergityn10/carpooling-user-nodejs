/**
 * Modo invitado: navegación de solo lectura sin sesión.
 *
 * Comprueba que:
 * - los endpoints de lectura pública responden sin token,
 * - a un anónimo no se le exponen datos personales (asistentes a eventos,
 *   fecha de nacimiento, ubicación, contacto del organizador),
 * - todo lo demás sigue exigiendo sesión y responde 401 AUTH_REQUIRED.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import rabbitmq from "../../app/lib/rabbitmq.js";
import prisma from "../../app/lib/prisma.js";
import cacheService from "../../app/services/cacheService.js";

const DAY = 24 * 60 * 60 * 1000;
const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

function request(server, { method = "GET", path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: server.address().port,
        path,
        method,
        headers: payload
          ? { "Content-Type": "application/json", ...headers }
          : headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Modo invitado: lectura pública sin sesión", () => {
  let server;
  const originals = {};
  const calls = {};

  const patch = (model, method, fn) => {
    originals[`${model}.${method}`] ??= prisma[model][method];
    prisma[model][method] = async (...args) => {
      calls[`${model}.${method}`] = (calls[`${model}.${method}`] ?? 0) + 1;
      return fn(...args);
    };
  };

  before(async () => {
    process.env.NODE_ENV = "test";

    const future = (days) => new Date(Date.now() + days * DAY);

    patch("tag", "findMany", () => [{ id: 1, name: "Música" }]);
    patch("platformEvent", "findMany", () => [
      {
        id: EVENT_ID,
        name: "Concierto",
        start_date: future(10),
        end_date: future(11),
        latitude: null,
        longitude: null,
        enterprise_id: null,
        tags: [],
        _count: { participants: 4 },
      },
    ]);
    patch("serviceEvent", "findMany", () => []);
    patch("platformEvent", "findUnique", () => ({
      id: EVENT_ID,
      name: "Concierto",
      start_date: future(10),
      end_date: future(11),
      enterprise_id: "ent-1",
      enterprise: {
        id: "ent-1",
        name: "ACME",
        logo: null,
        website: "https://acme.test",
        cif: "B00000000",
        email: "contacto@acme.test",
        phone: "600000000",
      },
      tags: [],
    }));
    patch("eventParticipant", "count", () => 3);
    patch("eventParticipant", "findMany", () => [
      {
        joined_at: new Date(),
        user: { id: USER_ID, name: "Ana", ciudad: "Sevilla" },
      },
    ]);
    patch("user", "findUnique", () => ({
      id: USER_ID,
      name: "Ana",
      surname: "López",
      img_perfil: null,
      about_me: "Hola",
      genero: "mujer",
      fecha_nacimiento: "1990-05-01",
      ciudad: "Sevilla",
      provincia: "Sevilla",
      pais: "España",
      created_at: new Date(),
      cars: [],
      commentsReceived: [],
      _count: { eventParticipations: 2 },
    }));
    patch("user", "findMany", () => [
      { id: USER_ID, name: "Ana", surname: "López", img_perfil: null },
    ]);

    const { default: app } = await import("../../app/index.js");
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
  });

  beforeEach(async () => {
    await cacheService.clear();
    for (const key of Object.keys(calls)) delete calls[key];
  });

  after(async () => {
    for (const [key, fn] of Object.entries(originals)) {
      const [model, method] = key.split(".");
      prisma[model][method] = fn;
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    await rabbitmq.close();
  });

  describe("endpoints de lectura accesibles sin token", () => {
    it("GET /api/tags devuelve las etiquetas para los filtros", async () => {
      const res = await request(server, { path: "/api/tags" });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.tags, [{ id: 1, name: "Música" }]);
    });

    it("GET /api/events/discover devuelve un feed genérico sin personalizar", async () => {
      const res = await request(server, { path: "/api/events/discover" });
      assert.equal(res.status, 200);
      assert.deepEqual(
        res.json.events.map((e) => e.id),
        [EVENT_ID],
      );
      assert.equal(res.json.events[0].is_my_enterprise, false);
      assert.equal(res.json.events[0].coworkers_going, 0);
      // Sin sesión no se consulta nada del usuario
      assert.equal(calls["userInterest.findMany"], undefined);
    });

    it("GET /api/events/discover?scope=enterprise sin sesión devuelve una lista vacía", async () => {
      const res = await request(server, {
        path: "/api/events/discover?scope=enterprise",
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.events, []);
    });
  });

  describe("minimización de datos personales para anónimos", () => {
    it("GET /api/events/:id muestra cuántos asisten, pero no quiénes", async () => {
      const res = await request(server, { path: `/api/events/${EVENT_ID}` });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.participants, []);
      assert.equal(res.json.total_participants, 3);
      assert.deepEqual(res.json.event.participants, []);
      assert.equal(res.json.event.total_participants, 3);
      assert.equal(res.json.has_joined, false);
      assert.equal(calls["eventParticipant.findMany"], undefined);
    });

    it("GET /api/events/:id no expone el email ni el teléfono del organizador", async () => {
      const res = await request(server, { path: `/api/events/${EVENT_ID}` });
      const { enterprise } = res.json.event;
      assert.equal(enterprise.name, "ACME");
      assert.equal(enterprise.email, undefined);
      assert.equal(enterprise.phone, undefined);
    });

    it("GET /api/events/:id/participants devuelve solo el total", async () => {
      const res = await request(server, {
        path: `/api/events/${EVENT_ID}/participants`,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.participants, []);
      assert.equal(res.json.total_participants, 3);
      assert.equal(calls["eventParticipant.findMany"], undefined);
    });

    it("GET /api/users/:id/profile oculta fecha de nacimiento, género y ubicación", async () => {
      const res = await request(server, {
        path: `/api/users/${USER_ID}/profile`,
      });
      assert.equal(res.status, 200);
      const { user } = res.json;
      assert.equal(user.name, "Ana");
      assert.equal(user.about_me, "Hola");
      for (const field of [
        "fecha_nacimiento",
        "genero",
        "ciudad",
        "provincia",
      ]) {
        assert.equal(user[field], undefined, `${field} no debe exponerse`);
      }
    });

    it("POST /api/users/public/batch rechaza lotes de más de 50 usuarios", async () => {
      const ids = Array.from({ length: 51 }, (_, i) => `id-${i}`);
      const res = await request(server, {
        method: "POST",
        path: "/api/users/public/batch",
        body: { ids },
      });
      assert.equal(res.status, 400);
      assert.equal(res.json.code, "VALIDATION_ERROR");
      assert.equal(calls["user.findMany"], undefined);
    });

    it("POST /api/users/public/batch acepta lotes válidos", async () => {
      const res = await request(server, {
        method: "POST",
        path: "/api/users/public/batch",
        body: { ids: [USER_ID] },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.users.length, 1);
    });
  });

  describe("con sesión la respuesta no cambia", () => {
    let authHeader;

    before(async () => {
      const { default: jsonwebtoken } = await import("jsonwebtoken");
      const { PRIVATE_KEY, JWT_ALGORITHM } = await import(
        "../../app/utils/jwtKeys.js"
      );
      const token = jsonwebtoken.sign(
        { userId: USER_ID, email: "ana@test.local", role: "user" },
        PRIVATE_KEY,
        { expiresIn: "5m", algorithm: JWT_ALGORITHM },
      );
      authHeader = { Authorization: `Bearer ${token}` };
      patch("user", "findFirst", () => ({
        id: USER_ID,
        email: "ana@test.local",
        role: { id: 1, name: "user" },
      }));
    });

    it("GET /api/events/:id muestra la lista de asistentes", async () => {
      const res = await request(server, {
        path: `/api/events/${EVENT_ID}`,
        headers: authHeader,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.participants.length, 1);
      assert.equal(res.json.participants[0].name, "Ana");
      assert.equal(res.json.has_joined, true);
    });

    it("GET /api/users/:id/profile incluye los campos del perfil", async () => {
      const res = await request(server, {
        path: `/api/users/${USER_ID}/profile`,
        headers: authHeader,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.user.ciudad, "Sevilla");
      assert.equal(res.json.user.fecha_nacimiento, "1990-05-01");
    });
  });

  describe("todo lo demás sigue exigiendo sesión", () => {
    const PROTECTED = [
      { method: "GET", path: "/api/users/info" },
      { method: "GET", path: "/api/users/unique-by-location?location=Sevilla" },
      { method: "GET", path: `/api/users/${USER_ID}` },
      { method: "GET", path: "/api/events/me/joined" },
      { method: "GET", path: `/api/events/${EVENT_ID}/participants/details` },
      { method: "POST", path: `/api/events/${EVENT_ID}/join` },
      { method: "GET", path: "/api/user/me/interests" },
      { method: "GET", path: "/api/event-alerts" },
      { method: "GET", path: "/api/payment/wallet-balance" },
      { method: "GET", path: "/api/cars/user/abc" },
    ];

    for (const { method, path } of PROTECTED) {
      it(`${method} ${path} responde 401 AUTH_REQUIRED sin sesión`, async () => {
        const res = await request(server, { method, path });
        assert.equal(res.status, 401);
        assert.equal(res.json.code, "AUTH_REQUIRED");
      });
    }

    it("un token inválido responde 401 TOKEN_INVALID (no AUTH_REQUIRED)", async () => {
      const res = await request(server, {
        path: "/api/users/info",
        headers: { Authorization: "Bearer no-es-un-jwt" },
      });
      assert.equal(res.status, 401);
      assert.equal(res.json.code, "TOKEN_INVALID");
    });

    it("un token inválido en un endpoint público se trata como anónimo", async () => {
      const res = await request(server, {
        path: "/api/tags",
        headers: { Authorization: "Bearer no-es-un-jwt" },
      });
      assert.equal(res.status, 200);
    });
  });
});
