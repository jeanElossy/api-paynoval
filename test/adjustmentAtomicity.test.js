"use strict";

/**
 * AJUSTEMENT DE L'ÉQUIPE : TOUT OU RIEN (2026-12-24, points J1 et J2)
 *
 * Sans session Mongo, les étapes s'exécutaient l'une après l'autre ; et un
 * doublon introuvable était annoncé « exécuté » sans qu'aucun argent ne bouge.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.OPERATIONS_TREASURY_USER_ID ||= "64b000000000000000000009";

const db = require("../src/config/db");
let startSession;
db.getTxConn = () => ({ readyState: 1, models: {}, startSession: () => startSession() });

const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const calls = [];
let existing = null;
let createError = null;
const chain = (value) => ({ select: () => ({ session() {}, lean: async () => value }) });

stub("../src/models/Transaction", () => ({
  findOne: () => chain(existing),
  create: async (docs) => {
    calls.push("create");
    if (createError) throw createError;
    return docs.map((d) => ({ _id: "t1", ...d }));
  },
}));
stub("../src/models/TxWalletBalance", () => ({
  findOne: () => chain({ amount: 100, availableAmount: 100 }),
  credit: async () => calls.push("credit"),
  debit: async () => calls.push("debit"),
}));

const { executeAdminAdjustment, buildReference } = require("../src/services/adminAdjustmentExecutionService");

const payload = {
  adjustmentId: "64b000000000000000000001",
  userId: "64b000000000000000000002",
  direction: "credit",
  amount: 25,
  currency: "CAD",
  reason: "geste commercial",
  category: "commercial_gesture",
};
const working = async () => ({ withTransaction: (fn) => fn(), endSession() {} });
const reset = () => {
  calls.length = 0;
  existing = null;
  createError = null;
  startSession = working;
};

test("aucune session Mongo : refus 503, et rien n'est écrit", async () => {
  for (const failure of [
    async () => {
      throw new Error("pas de connexion");
    },
    async () => ({
      endSession() {},
      withTransaction: async () => {
        throw Object.assign(new Error("Transaction numbers are only allowed on a replica set member"), { code: 20 });
      },
    }),
  ]) {
    reset();
    startSession = failure;
    await assert.rejects(executeAdminAdjustment(payload), { status: 503, code: "ATOMIC_SESSION_UNAVAILABLE" });
    assert.deepEqual(calls, []);
  }
});

test("doublon en base mais ajustement introuvable : conflit, jamais « exécuté »", async () => {
  reset();
  createError = Object.assign(new Error("E11000"), { code: 11000 });
  await assert.rejects(executeAdminAdjustment(payload), { status: 409, code: "ADJUSTMENT_CONFLICT" });
});

test("rejeu : le même ajustement est rendu, un autre montant est refusé", async () => {
  reset();
  existing = { _id: "t1", reference: buildReference(payload.adjustmentId), amount: 25, currency: "CAD", metadata: { direction: "credit" } };
  const result = await executeAdminAdjustment(payload);
  assert.equal(result.replayed, true);
  assert.equal(result.transactionId, "t1");

  await assert.rejects(executeAdminAdjustment({ ...payload, amount: 2500 }), { code: "ADJUSTMENT_CONFLICT" });
  assert.deepEqual(calls, []);
});
