"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { readClientRiskSignals } = require("../src/services/risk/clientRiskSignals");
const { codeConformite } = require("../src/controllers/internalAdminCompliance.controller");

const A = "a".repeat(24);
const B = "b".repeat(24);

function models({ logs = [], reviews = [], fail = false } = {}) {
  const seen = {};
  const chain = { select: () => chain, lean: () => chain, cursor: () => (async function* () { if (fail) throw new Error("base"); yield* logs; })() };
  return {
    seen,
    AMLLog: { find: (q) => { seen.logs = q; return chain; } },
    ReviewCase: { aggregate: async (p) => { seen.reviews = p[0].$match; return reviews; } },
    codeOf: codeConformite,
    toObjectId: (id) => id,
  };
}

test("compte par client, zéro compris, et rien d'autre que des comptes", async () => {
  const m = models({
    logs: [
      { userId: A, details: { code: "PEP_SANCTIONED" } },
      { userId: A, flagReason: "Sanctions screening: SANCTIONS_HIT" },
      { userId: A, details: { code: "BLACKLISTED_EMAIL" } },
      { userId: A, details: { code: "AML_MANUAL_REVIEW" } },
    ],
    reviews: [{ _id: { userId: A, status: "rejected" }, n: 2 }, { _id: { userId: A, status: "approved" }, n: 1 }],
  });
  assert.deepEqual(await readClientRiskSignals({ userIds: [A, B], ...m }), {
    [A]: { sanctionsHits: 2, blacklistHits: 1, reviewsOpened: 3, reviewsRejected: 2 },
    [B]: { sanctionsHits: 0, blacklistHits: 0, reviewsOpened: 0, reviewsRejected: 0 },
  });
  assert.deepEqual(m.seen.logs.mode, { $ne: "sandbox" });
  assert.deepEqual(m.seen.reviews.mode, { $ne: "sandbox" });
});

test("une lecture en échec lève : jamais « aucun signal »", async () => {
  await assert.rejects(readClientRiskSignals({ userIds: [A], ...models({ fail: true }) }), /base/);
});
