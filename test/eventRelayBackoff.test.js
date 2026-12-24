"use strict";

/** RELAIS D'ÉVÉNEMENTS : une panne Redis ne perd plus rien (2026-12-24, point V7). */
const test = require("node:test");
const assert = require("node:assert/strict");

const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const updates = [];
const filters = [];
let queue = [];
require("../src/config/db").getTxConn = () => ({});
stub("../src/models/DomainEvent", () => ({
  findOneAndUpdate: (filter) => {
    filters.push(filter);
    return { lean: async () => queue.shift() || null };
  },
  updateOne: async (filter, update) => updates.push({ id: filter._id, update }),
}));

let publish;
stub("../src/services/events/stream", { clientOuNull: () => ({}), xadd: (e) => publish(e) });

const relay = require("../src/services/events/relay");
const silent = { error() {}, warn() {}, info() {} };

const run = async (events, xadd) => {
  updates.length = 0;
  queue = [...events];
  publish = xadd;
  return relay.tick({ logger: silent });
};

test("un événement souvent refusé est réessayé plus tard, jamais abandonné", async () => {
  const before = Date.now();
  await run([{ _id: "a", attempts: 12 }], async () => {
    throw new Error("trop gros");
  });

  assert.ok(!("attempts" in filters[0]), "un plafond d'essais dans la sélection abandonne l'événement");
  const next = updates[0].update.$set.claimedUntil.getTime() - before;
  assert.ok(next >= 9 * 60 * 1000 && next <= 11 * 60 * 1000, `attente de ${next} ms`);
});

test("les premiers essais restent rapprochés", async () => {
  const before = Date.now();
  await run([{ _id: "a", attempts: 1 }], async () => {
    throw new Error("raté");
  });
  assert.ok(updates[0].update.$set.claimedUntil.getTime() - before < 2000);
});

test("Redis absent en cours de lot : le reste repart sans essai compté", async () => {
  const result = await run([{ _id: "a", attempts: 1 }, { _id: "b", attempts: 1 }, { _id: "c", attempts: 1 }], async (e) =>
    e._id === "a" ? "1-0" : null
  );

  assert.equal(result.publies, 1);
  assert.deepEqual(updates.slice(1).map((u) => [u.id, u.update.$inc.attempts, u.update.$set.claimedUntil]), [
    ["b", -1, null],
    ["c", -1, null],
  ]);
});
