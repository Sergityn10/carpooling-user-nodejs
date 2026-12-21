import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import jsonwebtoken from "jsonwebtoken";
import prisma from "../../app/lib/prisma.js";
import { enterpriseAuthorization } from "../../app/middlewares/enterpriseAuthorization.js";
import { PRIVATE_KEY, JWT_ALGORITHM } from "../../app/utils/jwtKeys.js";

function mockRes() {
  const res = { statusCode: null, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

function signEnterpriseToken(payload, expiresIn = "1h") {
  return jsonwebtoken.sign(payload, PRIVATE_KEY, {
    algorithm: JWT_ALGORITHM,
    expiresIn,
  });
}

async function runMiddleware(req) {
  const res = mockRes();
  let nextCalled = false;
  await enterpriseAuthorization.isEnterpriseLoged(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

describe("isEnterpriseLoged: distingue sesión caducada (401) de organización inactiva (403)", () => {
  let originalFindUnique;
  let originalMemberFindFirst;

  beforeEach(() => {
    originalFindUnique = prisma.enterprise.findUnique;
    originalMemberFindFirst = prisma.enterpriseMember.findFirst;
    prisma.enterpriseMember.findFirst = async () => null;
  });

  afterEach(() => {
    prisma.enterprise.findUnique = originalFindUnique;
    prisma.enterpriseMember.findFirst = originalMemberFindFirst;
  });

  after(async () => {
    await prisma.$disconnect().catch(() => {});
  });

  test("sin token responde 401", async () => {
    const { res, nextCalled } = await runMiddleware({ cookies: {}, headers: {} });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("token caducado responde 401 (no 403)", async () => {
    const token = signEnterpriseToken({ enterprise_id: "ent-1" }, "-10s");
    const { res, nextCalled } = await runMiddleware({
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("token firmado con otra clave responde 401", async () => {
    const token = jsonwebtoken.sign({ enterprise_id: "ent-1" }, "otra-clave");
    const { res } = await runMiddleware({
      cookies: { enterprise_access_token: token },
      headers: {},
    });
    assert.equal(res.statusCode, 401);
  });

  test("organización suspendida responde 403", async () => {
    prisma.enterprise.findUnique = async () => ({
      id: "ent-1",
      is_active: false,
      is_deleted: false,
    });
    const token = signEnterpriseToken({ enterprise_id: "ent-1" });
    const { res, nextCalled } = await runMiddleware({
      cookies: { enterprise_access_token: token },
      headers: {},
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });

  test("organización eliminada responde 403", async () => {
    prisma.enterprise.findUnique = async () => ({
      id: "ent-1",
      is_active: true,
      is_deleted: true,
    });
    const token = signEnterpriseToken({ enterprise_id: "ent-1" });
    const { res } = await runMiddleware({
      cookies: { enterprise_access_token: token },
      headers: {},
    });
    assert.equal(res.statusCode, 403);
  });

  test("organización activa continúa y adjunta req.enterprise", async () => {
    prisma.enterprise.findUnique = async () => ({
      id: "ent-1",
      name: "Edennia",
      is_active: true,
      is_deleted: false,
    });
    const token = signEnterpriseToken({ enterprise_id: "ent-1" });
    const req = { cookies: { enterprise_access_token: token }, headers: {} };
    const { res, nextCalled } = await runMiddleware(req);
    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, null);
    assert.equal(req.enterprise.id, "ent-1");
  });

  test("reviseEnterprise mantiene su contrato (objeto o false)", async () => {
    prisma.enterprise.findUnique = async () => ({
      id: "ent-1",
      is_active: false,
      is_deleted: false,
    });
    const token = signEnterpriseToken({ enterprise_id: "ent-1" });
    const result = await enterpriseAuthorization.reviseEnterprise({
      cookies: { enterprise_access_token: token },
      headers: {},
    });
    assert.equal(result, false);
  });
});
