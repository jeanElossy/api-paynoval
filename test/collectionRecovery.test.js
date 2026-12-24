"use strict";

/**
 * UN INVITÉ DÉBITÉ, C'EST UNE CAGNOTTE CRÉDITÉE (2026-12-24)
 *
 * Défauts couverts : l'annonce au backend échouait et la réémission du rappel
 * passait pour un doublon ; un paiement sans rappel n'était jamais relu ; un
 * succès arrivé après un échec enregistré était ignoré.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const events = [];
const alerts = [];
const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("../src/services/events/publisher", { publishDomainEvent: async (e) => void events.push(e) });
stub("../src/utils/alert", { sendMoneyAlert: async (a) => void alerts.push(a) });

const { confirmCollection } = require("../src/services/collections/collectionService");
const { announceCollection } = require("../src/services/collections/collectionAnnouncement");
const { syncCollectionsOnce } = require("../src/services/collections/collectionSync");

const INTENT = {
  _id: "abc",
  reference: "COL-1",
  status: "pending",
  provider: "monerails",
  rail: "mobilemoney",
  amount: 5000,
  currency: "XOF",
  purpose: "cagnotte_participation",
  target: { cagnotteId: "cag-1" },
  settledAt: null,
};

/** Base minimale, avec le vrai filtre d'état. */
function database(over = {}) {
  const doc = { ...INTENT, ...over };
  return {
    doc,
    models: {
      CollectionIntent: {
        findOne: () => ({ lean: async () => ({ ...doc }) }),
        async updateOne(filter, change) {
          if (filter.status && filter.status !== doc.status) return { modifiedCount: 0 };
          Object.assign(doc, change.$set);
          return { modifiedCount: 1 };
        },
      },
    },
  };
}

const paid = { reference: "COL-1", providerStatus: "completed", amountVerified: true, amount: 5000, currency: "XOF" };

test.beforeEach(() => {
  events.length = 0;
  alerts.length = 0;
});

test("annonce perdue : la réémission du rappel l'annonce de nouveau, sans second événement", async () => {
  const conn = database();
  assert.equal((await confirmCollection(conn, paid)).outcome, "succeeded");
  // Le backend n'a pas répondu : `settledAt` manque.
  assert.equal((await confirmCollection(conn, paid)).outcome, "succeeded");
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.cagnotteId, "cag-1");

  conn.doc.settledAt = new Date();
  assert.equal((await confirmCollection(conn, paid)).outcome, "replay");
});

test("deux rappels simultanés ne confirment qu'une fois", async () => {
  const conn = database();
  const outcomes = await Promise.all([confirmCollection(conn, paid), confirmCollection(conn, paid)]);
  assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ["replay", "succeeded"]);
  assert.equal(events.length, 1);
});

test("payé après un échec enregistré : le paiement compte", async () => {
  const conn = database({ status: "failed", lastErrorCode: "COLLECT_CALL_FAILED" });
  assert.equal((await confirmCollection(conn, paid)).outcome, "succeeded");
  assert.equal(conn.doc.status, "succeeded");
  assert.equal(conn.doc.lastErrorCode, "");
});

test("payé après un échec, mais d'un autre montant : refusé", async () => {
  const conn = database({ status: "failed" });
  await assert.rejects(() => confirmCollection(conn, { ...paid, amount: 50 }), { code: "SETTLEMENT_AMOUNT_MISMATCH" });
  assert.equal(conn.doc.status, "failed");
});

test("échec après un succès : rien n'est défait, l'équipe est alertée", async () => {
  const conn = database({ status: "succeeded", settledAt: new Date() });
  assert.equal((await confirmCollection(conn, { ...paid, providerStatus: "failed" })).outcome, "conflict");
  assert.equal(conn.doc.status, "succeeded");
  assert.equal(alerts[0].type, "COLLECTION_FAILURE_AFTER_SUCCESS");
});

test("annonce refusée : jamais marquée réglée, une seule alerte, à la troisième", async () => {
  let attempts = 0;
  const settled = [];
  const deps = {
    notify: async () => {
      throw Object.assign(new Error("refus"), { code: "PRINCIPAL_CALLBACK_FAILED" });
    },
    markSettled: async (r) => settled.push(r),
    countFailure: async () => (attempts += 1),
    alert: async (a) => alerts.push(a),
  };
  for (let i = 0; i < 5; i += 1) await assert.rejects(() => announceCollection({}, INTENT, deps));
  assert.equal(settled.length, 0);
  assert.equal(alerts.length, 1);

  await announceCollection({}, INTENT, { ...deps, notify: async () => ({ reference: "R" }) });
  assert.deepEqual(settled, ["COL-1"]);
});

/* ------------------------------------------------------------- la reprise */

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const minutesAgo = (n) => new Date(NOW - n * 60_000);

async function sync({ open = [], unannounced = [], retrieval }) {
  const calls = [];
  const bilan = await syncCollectionsOnce({
    deps: {
      now: () => NOW,
      findOpen: async () => open,
      findUnannounced: async () => unannounced,
      touch: async (i, set) => calls.push(["touch", set?.status || set?.lastErrorCode || null]),
      retrieve: async () => {
        if (retrieval instanceof Error) throw retrieval;
        return retrieval;
      },
      confirm: async (p) => (calls.push(["confirm", p.providerStatus, p.amount]), { outcome: "succeeded", intent: INTENT }),
      announce: async (i) => calls.push(["announce", i.reference]),
      alert: async (a) => calls.push(["alert", a.type]),
    },
  });
  return { bilan, calls };
}

const pending = { ...INTENT, providerReference: "col_1", createdAt: minutesAgo(40) };
const found = (canonicalStatus) => ({
  outcome: "ok",
  found: true,
  object: { id: "col_1", canonicalStatus, status: canonicalStatus, amount: 5000, currency: "XOF" },
});

test("rappel perdu : le paiement est relu, confirmé puis annoncé", async () => {
  const { calls } = await sync({ open: [pending], retrieval: found("completed") });
  assert.deepEqual(calls, [["confirm", "completed", 5000], ["announce", "COL-1"]]);
});

test("relecture impossible : rien n'est décidé", async () => {
  const { calls, bilan } = await sync({ open: [pending], retrieval: { outcome: "uncertain" } });
  assert.deepEqual(calls, [["touch", null]]);
  assert.equal(bilan.waiting, 1);
});

test("jamais arrivé chez le prestataire : il échoue après le délai de grâce", async () => {
  const lost = { ...pending, providerReference: "", status: "created" };
  const { calls } = await sync({ open: [lost], retrieval: { outcome: "ok", found: false } });
  assert.deepEqual(calls, [["touch", "failed"]]);
});

test("ordre introuvable : une seule alerte par paiement", async () => {
  const gone = { outcome: "refused" };
  assert.deepEqual((await sync({ open: [pending], retrieval: gone })).calls[0], ["alert", "MONERAILS_ORDER_MISSING"]);
  const again = await sync({ open: [{ ...pending, lastErrorCode: "MONERAILS_ORDER_MISSING" }], retrieval: gone });
  assert.equal(again.calls.some((c) => c[0] === "alert"), false);
});

test("une erreur sur un paiement n'arrête pas les annonces en retard", async () => {
  const { calls, bilan } = await sync({ open: [pending], unannounced: [INTENT], retrieval: new Error("réseau") });
  assert.equal(bilan.errors, 1);
  assert.deepEqual(calls, [["announce", "COL-1"]]);
});
