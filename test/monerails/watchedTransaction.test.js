"use strict";

/**
 * CONSULTER SON OPÉRATION LANCE LA RELECTURE (2026-12-26) : le vrai contrôleur
 * tourne ; la base, la mise en forme et la relecture sont remplacées.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const OWNER = "6b062e76e0b4d4442014389a";
const doc = { status: "processing", toJSON: () => ({ userId: OWNER, status: "processing" }) };
const watched = [];
let answer = () => Promise.resolve(false);

stub("../../src/services/transactions/shared/runtime", {
  mongoose: { Types: { ObjectId: { isValid: () => true } } },
  Transaction: { findById: async () => doc },
});
stub("../../src/services/transactions/shared/helpers", { pickAuthedUserId: (req) => req.userId });
stub("../../src/models/transactionSerializer", { toClientTransaction: (tx) => tx });
stub("../../src/services/monerails/monerailsSync", {
  refreshWatchedOrder: (tx) => {
    watched.push(tx);
    return answer();
  },
});

const { getTransactionController } = require("../../src/services/transactions/handlers/getTransaction");

async function open(userId) {
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await getTransactionController({ params: { id: "x" }, userId }, res, (err) => { throw err; });
  return res;
}

test("le titulaire regarde son opération : relecture lancée, réponse rendue sans l'attendre", async () => {
  answer = () => new Promise(() => {}); // prestataire muet
  const res = await open(OWNER);
  assert.equal(res.code, 200);
  assert.deepEqual(watched, [doc]);
});

test("l'opération d'un autre : introuvable, et rien n'est relu", async () => {
  watched.length = 0;
  assert.equal((await open("000000000000000000000000")).code, 404);
  assert.deepEqual(watched, []);
});
