"use strict";

/**
 * L'ENVOI AU PRESTATAIRE EST PRIS AVANT D'ÊTRE FAIT (2026-12-24)
 *
 * Défauts couverts : un versement en revue partait ; l'ordre partait pendant que
 * la transaction était encore annulable ; deux envois simultanés étaient
 * possibles ; un arrêt pendant l'appel ne laissait aucune trace ; une panne
 * réseau pouvait passer pour un refus. Le vrai handler est exécuté sur un
 * document en mémoire.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const registryPath = require.resolve("../src/services/transactions/providers/providerExecutorRegistry");
const notificationPath = require.resolve("../src/services/transactions/transactionNotificationService");
const fundsPath = require.resolve("../src/services/transactions/shared/outboundFailureFunds");

const state = { execute: null, notified: [], returned: 0 };
const stub = (path, exports) => {
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub(registryPath, { resolveExecutor: () => ({ provider: "monerails", execute: (args) => state.execute(args) }) });
stub(notificationPath, { notifyTransactionEvent: async (_tx, status) => state.notified.push(status) });
stub(fundsPath, {
  resolveSourceCurrency: () => "XOF",
  returnOutboundFundsOnFailure: async ({ tx }) => {
    state.returned += 1;
    tx.reserveReleased = true;
    return { returned: true, kind: "release" };
  },
});

// Aucune base : une session factice, sans transaction partagée.
const db = require("../src/config/db");
const fakeConn = { readyState: 1, startSession: async () => ({ endSession() {} }) };
db.getTxConn = () => fakeConn;
db.getUsersConn = () => ({ readyState: 1 });

const runtime = require("../src/services/transactions/shared/runtime");
const {
  submitExternalExecution,
  submissionClaimFilter,
  SUBMISSION_LEASE_MS,
} = require("../src/services/transactions/handlers/submitExternalExecution");

const get = (doc, path) => path.split(".").reduce((o, k) => o?.[k], doc);

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === "$or") return cond.some((c) => matches(doc, c));
    const value = get(doc, key);
    if (cond && typeof cond === "object" && "$ne" in cond) return value !== cond.$ne;
    if (cond && typeof cond === "object" && "$lte" in cond) return value !== undefined && value <= cond.$lte;
    return String(value) === String(cond);
  });
}

function world(overrides = {}) {
  const db = {
    _id: "64b000000000000000000001",
    reference: "PNV-1",
    status: "pending",
    providerStatus: "FUNDS_RESERVED",
    provider: "monerails",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    mode: "live",
    fundsReserved: true,
    fundsCaptured: false,
    beneficiaryCredited: false,
    reserveReleased: false,
    metadata: {},
    ...overrides,
  };
  const load = () => ({
    ...structuredClone(db),
    async save() {
      const { save, ...fields } = this;
      Object.assign(db, structuredClone(fields));
    },
  });
  // `findById(id)` s'attend tel quel ou avec `.session()`.
  const query = () => ({ session: async () => load(), then: (ok, ko) => Promise.resolve(load()).then(ok, ko) });

  runtime.overrideModels({
    Transaction: {
      findById: query,
      async findOneAndUpdate(filter, update) {
        if (!matches(db, filter)) return null;
        for (const [path, value] of Object.entries(update.$set)) {
          const keys = path.split(".");
          const last = keys.pop();
          const target = keys.reduce((o, k) => (o[k] = o[k] || {}), db);
          target[last] = value;
        }
        return load();
      },
    },
  });
  Object.assign(state, { execute: async () => ({ ok: true, providerReference: "mr_1", providerStatus: "pending" }), notified: [], returned: 0 });
  return db;
}

const submit = (extra = {}) => submitExternalExecution({ req: null, transactionId: "64b000000000000000000001", ...extra });

test.after(() => runtime.restoreModels());

for (const status of ["pending_review", "cancelled", "failed", "locked", "confirmed", "relaunch", "created"]) {
  test(`une transaction « ${status} » ne part jamais chez le prestataire`, async () => {
    const db = world({ status });
    let sent = 0;
    state.execute = async () => (sent += 1);
    await assert.rejects(submit(), { status: 409, code: "TRANSACTION_NOT_SUBMITTABLE" });
    assert.equal(sent, 0);
    assert.equal(db.status, status);
  });
}

test("pendant l'appel, la transaction est déjà « en cours » : l'annulation est interdite", async () => {
  const db = world();
  let seen;
  state.execute = async () => {
    seen = { status: db.status, inFlight: db.metadata.execution.inFlight, startedAt: db.metadata.execution.startedAt };
    return { ok: true, providerReference: "mr_1", providerStatus: "pending" };
  };
  await submit();

  assert.equal(seen.status, "processing");
  assert.equal(seen.inFlight, true);
  assert.ok(Date.parse(seen.startedAt));
  assert.equal(db.metadata.execution.inFlight, false);
  assert.equal(db.providerReference, "mr_1");
});

test("deux envois simultanés : un seul ordre part", async () => {
  world();
  let sent = 0;
  state.execute = async () => {
    sent += 1;
    await new Promise((r) => setImmediate(r));
    return { ok: true, providerReference: "mr_1" };
  };
  const results = await Promise.allSettled([submit(), submit()]);

  assert.equal(sent, 1);
  assert.equal(results.filter((r) => r.status === "rejected")[0].reason.code, "EXECUTION_ALREADY_CLAIMED");
});

test("un envoi abandonné n'est repris que par la reprise, et après son délai", () => {
  const now = Date.now();
  const tx = { _id: "x", status: "processing" };
  const doc = (age) => ({
    _id: "x",
    status: "processing",
    metadata: { execution: { inFlight: true, startedAt: new Date(now - age).toISOString() } },
  });

  assert.equal(matches(doc(SUBMISSION_LEASE_MS + 1000), submissionClaimFilter({ tx, now })), false);
  assert.equal(matches(doc(SUBMISSION_LEASE_MS + 1000), submissionClaimFilter({ tx, now, resume: true })), true);
  assert.equal(matches(doc(1000), submissionClaimFilter({ tx, now, resume: true })), false);
});

test("refus du prestataire : échec, fonds rendus, client prévenu", async () => {
  const db = world();
  state.execute = async () => ({ ok: false, errorCode: "RECIPIENT_INVALID", providerStatus: "failed" });
  const out = await submit();

  assert.equal(out.status, "failed");
  assert.equal(db.failure.reason, "RECIPIENT_INVALID");
  assert.equal(state.returned, 1);
  assert.deepEqual(state.notified, ["failed"]);
});

test("erreur AVANT l'envoi : rien n'est parti, les fonds sont rendus", async () => {
  const db = world();
  state.execute = async () => {
    throw new Error("Unsupported card provider");
  };
  await submit();
  assert.equal(db.status, "failed");
  assert.equal(state.returned, 1);
});

test("erreur PENDANT l'envoi : issue inconnue, l'argent reste réservé", async () => {
  const db = world();
  state.execute = async () => {
    throw Object.assign(new Error("socket hang up"), { afterSend: true });
  };
  const out = await submit();

  assert.equal(out.status, "processing");
  assert.equal(db.metadata.execution.providerResponse.uncertain, true);
  assert.equal(state.returned, 0);
  assert.deepEqual(state.notified, []);
});

test("un rappel arrivé pendant l'appel a le dernier mot", async () => {
  const db = world();
  state.execute = async () => {
    Object.assign(db, { status: "confirmed", providerStatus: "SUCCESS", fundsCaptured: true });
    return { ok: false, errorCode: "TIMEOUT" };
  };
  await submit();

  assert.equal(db.status, "confirmed");
  assert.equal(db.providerStatus, "SUCCESS");
  assert.equal(state.returned, 0, "un versement réglé n'est pas remboursé");
});

test("sendToProvider : seule une erreur levée par l'adaptateur est « pendant l'envoi »", async () => {
  const { sendToProvider } = require("../src/services/transactions/providers/sendToProvider");

  await assert.rejects(sendToProvider({ payout: async () => { throw new Error("reset"); } }, "payout", {}), (e) => e.afterSend === true);
  const config = Object.assign(new Error("non configuré"), { name: "ProviderConfigError" });
  await assert.rejects(sendToProvider({ payout: async () => { throw config; } }, "payout", {}), (e) => e.afterSend === undefined);
});
