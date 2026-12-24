"use strict";

/** IDEMPOTENCE : registre muet et téléphone qui coupe (2026-12-24, point I2). */
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const db = require("../src/config/db");
let connected = true;
db.getTxConn = () => {
  if (!connected) throw new Error("base non connectée");
  return {};
};

const log = [];
let createError = null;
const path = require.resolve("../src/models/IdempotencyRecord");
const build = () => ({
  create: async () => {
    if (createError) throw createError;
    return {};
  },
  findOne: () => ({ lean: async () => null }),
  deleteOne: async () => log.push("delete"),
  updateOne: async (_f, u) => log.push(u.$set.status),
});
build.IN_PROGRESS_LEASE_MS = 60000;
require.cache[path] = { id: path, filename: path, loaded: true, exports: build };

const idempotency = require("../src/middleware/idempotency");

const call = async () => {
  log.length = 0;
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 200,
    setHeader() {},
    getHeader() {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  });
  let passed = false;
  const req = { method: "POST", baseUrl: "/api", path: "/confirm", body: {}, user: { _id: "u1" }, headers: { "idempotency-key": "cle-0123456789abcdef" } };
  await idempotency()(req, res, () => (passed = true));
  return { res, passed };
};

test("registre indisponible : l'opération est refusée, pas laissée passer", async () => {
  connected = false;
  const { res, passed } = await call();
  connected = true;
  assert.equal(passed, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "IDEMPOTENCY_UNAVAILABLE");
});

test("clé libérée à l'instant par une autre requête : 409, jamais un passage sans clé", async () => {
  createError = Object.assign(new Error("E11000"), { code: 11000 });
  const { res, passed } = await call();
  createError = null;
  assert.equal(passed, false);
  assert.equal(res.statusCode, 409);
});

test("le téléphone coupe pendant le paiement : la clé reste, puis la réponse est figée", async () => {
  const { res, passed } = await call();
  assert.equal(passed, true);

  res.emit("close");
  assert.deepEqual(log, [], "clé effacée : un second essai lancerait un second paiement");

  res.json({ success: true });
  assert.deepEqual(log, ["completed"]);
});

test("réponse envoyée sans JSON : la clé est libérée", async () => {
  const { res } = await call();
  res.emit("finish");
  assert.deepEqual(log, ["delete"]);
});
