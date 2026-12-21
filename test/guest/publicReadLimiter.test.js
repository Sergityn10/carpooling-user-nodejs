/**
 * publicReadLimiter: solo limita peticiones anónimas (modo invitado).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

const LIMIT = 3;

function get(server, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: server.address().port,
        path: "/",
        method: "GET",
        headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("publicReadLimiter", () => {
  let server;

  before(async () => {
    // El límite se lee al cargar el módulo: fijarlo antes de importarlo.
    process.env.PUBLIC_READ_RATE_LIMIT = String(LIMIT);
    const { publicReadLimiter } = await import(
      "../../app/middlewares/rateLimiter.js"
    );

    const app = express();
    app.use((req, _res, next) => {
      // Simula lo que haría tryAuthenticate con una sesión válida
      if (req.headers["x-test-user"]) req.user = { id: req.headers["x-test-user"] };
      next();
    });
    app.use(publicReadLimiter);
    app.get("/", (_req, res) => res.status(200).end());

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it("bloquea con 429 a un anónimo que supera el límite", async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      assert.equal(await get(server), 200);
    }
    assert.equal(await get(server), 429);
  });

  it("no limita a los usuarios con sesión desde la misma IP", async () => {
    for (let i = 0; i < LIMIT + 2; i += 1) {
      assert.equal(await get(server, { "x-test-user": "u-1" }), 200);
    }
  });
});
