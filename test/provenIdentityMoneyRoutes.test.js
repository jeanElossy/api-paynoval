"use strict";

/**
 * Identité PROUVÉE sur les routes d'argent du client (2026-12-13).
 *
 * Constaté :
 *  - le garde d'éligibilité de `/initiate` et `/confirm` lisait l'identité
 *    dans le CORPS (`userId`, `senderEmail`) quand `protect` n'avait posé
 *    aucun utilisateur (jeton de service seul), chargeait ce compte et lui
 *    rendait son rôle RÉEL ;
 *  - il rehaussait aussi le rôle d'une identité ASSERTÉE (`x-user-id`), que
 *    `protect` avait ramenée à `user` ;
 *  - un e-mail différent de celui du compte faisait « retrouver » un AUTRE
 *    compte par son adresse ;
 *  - la signature d'appareil était DISPENSÉE pour une identité assertée.
 * Avec le seul jeton de service, on pouvait donc initier un paiement au nom
 * de n'importe quel compte, sans son appareil. Ce test échoue si l'un revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const runtime = require("../src/services/transactions/shared/runtime");
const requireTransactionEligibility = require("../src/middleware/requireTransactionEligibility");
const { requireTransactionSignature } = require("../src/middleware/requireTransactionSignature");
const requireProvenUser = require("../src/middleware/requireProvenUser");

const USER_ID = "64b0000000000000000000b1";
const OTHER_ID = "64b0000000000000000000b2";

const ADMIN_PROFILE = Object.freeze({
  _id: USER_ID,
  email: "admin@example.test",
  fullName: "Admin Test",
  role: "superadmin",
  emailVerified: true,
  phoneVerified: true,
  kycStatus: "approved",
  accountStatus: "active",
});

function fakeUserModel(docs) {
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const calls = { findById: [], findOne: [] };
  const chain = (value) => ({
    select() {
      return this;
    },
    lean: async () => (value ? { ...value } : null),
  });
  return {
    calls,
    findById(id) {
      calls.findById.push(String(id));
      return chain(byId.get(String(id)) || null);
    },
    findOne(filter) {
      calls.findOne.push(filter);
      const hit = docs.find((d) => d.email === filter?.email) || null;
      return chain(hit);
    },
  };
}

function jsonRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}

async function runEligibility(req, docs) {
  const User = fakeUserModel(docs);
  runtime.overrideModels({ User });
  try {
    const res = jsonRes();
    let nextCalled = false;
    await requireTransactionEligibility(req, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled, User };
  } finally {
    runtime.restoreModels();
  }
}

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("éligibilité : jeton de service seul + `userId` / `senderEmail` dans le corps ⇒ 401, aucun compte chargé", async () => {
  const req = {
    method: "POST",
    originalUrl: "/api/v1/transactions/initiate",
    user: { _id: null, id: null, role: "gateway" },
    auth: { internal: true, assertedIdentity: false },
    body: { userId: USER_ID, senderEmail: ADMIN_PROFILE.email, meta: { userId: USER_ID }, metadata: { userId: USER_ID } },
  };
  const { nextCalled, res, User } = await runEligibility(req, [ADMIN_PROFILE]);

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "USER_NOT_AUTHENTICATED");
  assert.deepEqual(User.calls.findById, []);
  assert.deepEqual(User.calls.findOne, []);
  assert.equal(req.user._id, null, "req.user n'a pas pris l'identité du corps");
});

test("éligibilité : le profil frais ne REHAUSSE jamais le rôle décidé par protect", async () => {
  const req = {
    method: "POST",
    originalUrl: "/api/v1/transactions/confirm",
    user: { _id: USER_ID, id: USER_ID, role: "user", assertedRole: true },
    auth: { internal: true, assertedIdentity: true },
    body: {},
  };
  const { nextCalled } = await runEligibility(req, [ADMIN_PROFILE]);

  assert.equal(nextCalled, true);
  assert.equal(req.user.role, "user", "un superadmin asserté par en-tête reste « user »");
});

test("éligibilité : un e-mail différent ne fait jamais charger un AUTRE compte", async () => {
  const other = { ...ADMIN_PROFILE, _id: OTHER_ID, email: "autre@example.test", role: "user" };
  const req = {
    method: "POST",
    originalUrl: "/api/v1/transactions/initiate",
    user: { _id: USER_ID, id: USER_ID, email: "autre@example.test", role: "superadmin" },
    auth: { assertedIdentity: false },
    body: {},
  };
  const { nextCalled, User } = await runEligibility(req, [ADMIN_PROFILE, other]);

  assert.equal(nextCalled, true);
  assert.deepEqual(User.calls.findOne, []);
  assert.equal(String(req.user._id), USER_ID);
});

test("signature : une identité ASSERTÉE n'est plus dispensée — 401 USER_TOKEN_REQUIRED", async () => {
  const guard = requireTransactionSignature({
    Device: {
      exists: async () => {
        throw new Error("ne doit pas être consulté");
      },
    },
  });
  let error = null;
  await guard(
    { user: { _id: USER_ID }, auth: { assertedIdentity: true }, headers: {}, body: {} },
    {},
    (err) => {
      error = err || "next";
    }
  );
  assert.notEqual(error, "next");
  assert.equal(error.status, 401);
  assert.equal(error.code, "USER_TOKEN_REQUIRED");
});

test("identité prouvée exigée : requireProvenUser refuse l'assertée et le service seul", () => {
  const run = (req) => {
    let out = null;
    requireProvenUser(req, {}, (err) => {
      out = err || "next";
    });
    return out;
  };
  assert.equal(run({ user: { _id: null, role: "gateway" }, auth: { assertedIdentity: false } }).code, "USER_TOKEN_REQUIRED");
  assert.equal(run({ user: { _id: USER_ID }, auth: { assertedIdentity: true } }).code, "USER_TOKEN_REQUIRED");
  assert.equal(run({ user: { _id: USER_ID }, auth: { assertedIdentity: false } }), "next");
});

test("câblage : initier, confirmer, annuler exigent la session du titulaire, juste après protect", () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, "../src/routes/transactionsRoutes.js"), "utf8"));
  for (const route of ["/initiate", "/confirm", "/cancel"]) {
    const start = src.indexOf(`router.post(\n  "${route}",`);
    assert.ok(start > -1, route);
    const block = src.slice(start, src.indexOf("\n);", start));
    assert.match(block, /^router\.post\(\n {2}"[^"]+",\n {2}protect,\n {2}requireProvenUser,/, `${route} : protect puis requireProvenUser`);
  }
  assert.match(src, /const requireProvenUser = require\("\.\.\/middleware\/requireProvenUser"\)/);
});

test("le garde d'éligibilité ne lit plus aucune identité dans le corps", () => {
  const src = stripComments(
    fs.readFileSync(path.join(__dirname, "../src/middleware/requireTransactionEligibility.js"), "utf8")
  );
  assert.doesNotMatch(src, /req\.body\??\.(userId|senderEmail|meta\??\.userId|metadata\??\.userId|meta\??\.senderEmail|metadata\??\.senderEmail)/);
  assert.doesNotMatch(src, /bodyIdentity/);
  assert.doesNotMatch(src, /role: user\.role/);
});
