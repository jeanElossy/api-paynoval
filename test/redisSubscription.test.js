"use strict";

/** Redis absent au démarrage, puis revenu : l'invalidation doit repartir seule (2026-12-30). */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { keepSubscribed } = require("../src/services/redisSubscription");
const { initRuleCacheInvalidation, __resetInvalidation } = require("../src/services/pricing/ruleCache");
const { createBlacklistStore, INVALIDATION_CHANNEL } = require("../src/services/risk/blacklistStore");

const tick = () => new Promise((resolve) => setImmediate(resolve));

function client({ failures = 0 } = {}) {
  const c = new EventEmitter();
  c.calls = [];
  c.subscribe = async (channel) => {
    c.calls.push(channel);
    if (c.calls.length <= failures) throw new Error("max retries");
    return 1;
  };
  return c;
}

test("abonnement confirmé : un seul envoi, ioredis refait lui-même les suivants", async () => {
  const c = client();
  let late = 0;
  assert.equal(await keepSubscribed(c, "x", { onFailure: assert.fail, onLate: () => (late += 1) }), true);
  c.emit("ready");
  await tick();
  assert.deepEqual(c.calls, ["x"]);
  assert.equal(late, 0);
});

test("Redis absent au démarrage : pas de rejet, puis abonné au retour, une seule fois", async () => {
  const c = client({ failures: 1 });
  const errors = [];
  let late = 0;
  assert.equal(await keepSubscribed(c, "x", { onFailure: (e) => errors.push(e.message), onLate: () => (late += 1) }), false);
  assert.deepEqual(errors, ["max retries"]);
  c.emit("ready");
  c.emit("ready");
  await tick();
  c.emit("ready");
  await tick();
  assert.equal(c.calls.length, 2);
  assert.equal(late, 1);
});

test("prix : le régime annoncé attend Redis, et le dit quand il manque", async () => {
  const warnings = [];
  const c = client({ failures: 1 });
  const regime = initRuleCacheInvalidation({ publisher: { publish: async () => 1 }, subscriber: c, logger: { warn: (m) => warnings.push(m) } });
  assert.equal(await regime.pret, false);
  assert.match(warnings.join(), /CONSÉQUENCE/);
  assert.equal(await initRuleCacheInvalidation({ subscriber: client() }).pret, true);
  assert.equal(await initRuleCacheInvalidation({}).pret, false);
  __resetInvalidation();
});

test("liste noire : relue au retour de Redis, un ajout a pu être manqué", async () => {
  let reads = 0;
  const store = createBlacklistStore({ loadEntries: async () => { reads += 1; return []; }, logger: { warn() {} } });
  const c = client({ failures: 1 });
  assert.equal(await store.subscribe(c), false);
  assert.equal(reads, 0);
  c.emit("ready");
  await tick();
  await tick();
  assert.deepEqual(c.calls, [INVALIDATION_CHANNEL, INVALIDATION_CHANNEL]);
  assert.equal(reads, 1);
});
