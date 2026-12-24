"use strict";

/**
 * ÉCHÉANCE ET VERDICT TARDIF (2026-12-24)
 *
 * Défauts couverts : un versement chez le prestataire était annulé par le
 * calendrier et ses fonds rendus ; une réserve incomplète passait quand même à
 * `cancelled` ; un « payé » arrivé trop tard était ignoré sans trace. Le vrai
 * balayage et le vrai règlement tournent ici sur des documents en mémoire.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const events = [];
const alerts = [];
const notified = [];
const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("../src/services/events/publisher", {
  publishDomainEvent: async (e) => void events.push(e),
  publishDomainEventBestEffort: async (e) => void events.push(e),
});
stub("../src/services/transactions/transactionNotificationService", {
  notifyTransactionEvent: async (_t, status, _s, _c, o) => void notified.push([status, o?.senderOnly === true]),
});
stub("../src/services/transactions/shared/notifications", {
  notifyParties: async (_t, status) => void notified.push([status]),
});
const realAlert = require("../src/utils/alert");
stub("../src/utils/alert", { ...realAlert, sendMoneyAlert: async (p) => void alerts.push(p) });

const db = require("../src/config/db");
const session = { endSession() {}, withTransaction: async (fn) => fn(session), inTransaction: () => false, abortTransaction() {} };
db.getTxConn = () => ({ readyState: 1, startSession: async () => session });
db.getUsersConn = () => ({ readyState: 1 });

// Le grand livre est remplacé AVANT que `runtime` ne le lise.
const ledger = require("../src/services/ledgerService");
let releaseImpl = async () => {};
stub("../src/services/ledgerService", { ...ledger, releaseSenderReserve: (args) => releaseImpl(args) });
const aml = require("../src/services/aml");
stub("../src/services/aml", { ...aml, logTransaction: async () => {} });

const runtime = require("../src/services/transactions/shared/runtime");
const { expiryStatusFor, isAutoCancellableStatus } = require("../src/services/transactions/shared/autoCancelPolicy");
const { lateVerdictConflict } = require("../src/services/settlement/lateVerdict");
const { cancelExpiredTransactionNow } = require("../src/services/transactionAutoCancelService");
const { settleExternalTransaction } = require("../src/controllers/externalSettlementController");

const ID = "64b000000000000000000001";

function document(over = {}) {
  return {
    _id: ID,
    reference: "PNV-1",
    status: "pending",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    provider: "monerails",
    mode: "live",
    sender: "64b0000000000000000000aa",
    amount: 5000,
    amountSource: 5000,
    currencySource: "XOF",
    senderCurrencySymbol: "XOF",
    fundsReserved: true,
    fundsCaptured: false,
    beneficiaryCredited: false,
    reserveReleased: false,
    webhookHistory: [],
    metadata: {},
    saved: 0,
    async save() {
      this.saved += 1;
    },
    ...over,
  };
}

/* ---------------------------------------------------------- la politique */

test("un versement chez le prestataire n'est jamais annulé par le calendrier", () => {
  assert.equal(isAutoCancellableStatus("processing"), false);
  assert.equal(expiryStatusFor(document({ status: "processing" })), null);
});

test("ce qui attend encore quelqu'un expire, y compris une transaction bloquée", () => {
  for (const status of ["pending", "pending_review", "locked"]) {
    assert.equal(expiryStatusFor(document({ status })), "cancelled", status);
  }
  assert.equal(expiryStatusFor(document({ fundsCaptured: true })), null);
  assert.equal(expiryStatusFor(document({ beneficiaryCredited: true })), null);
  assert.equal(expiryStatusFor(document({ autoCancelledAt: new Date() })), null);
});

test("un dépôt jamais soumis échoue ; un dépôt remis au prestataire attend sa réponse", () => {
  const deposit = { status: "processing", flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL" };
  assert.equal(expiryStatusFor(document(deposit)), "failed");
  assert.equal(expiryStatusFor(document({ ...deposit, metadata: { execution: { submittedAt: "2026-12-01" } } })), null);
  assert.equal(expiryStatusFor(document({ ...deposit, metadata: { execution: { inFlight: true } } })), null);
  assert.equal(
    expiryStatusFor(document({ ...deposit, mode: "sandbox", metadata: { execution: { submittedAt: "2026-12-01" } } })),
    "failed"
  );
});

/* ---------------------------------------------------------- le balayage */

async function expire(doc, { failRelease = false } = {}) {
  events.length = 0;
  notified.length = 0;
  const released = [];
  const updates = [];
  releaseImpl = async ({ amount, currency }) => {
    if (failRelease) throw new Error("Réserve insuffisante");
    released.push([amount, currency]);
  };
  const chain = (value) => ({ session: async () => value, then: (r) => r(value) });
  runtime.overrideModels({
    Transaction: {
      findOne: () => chain(doc),
      findOneAndUpdate: async () => doc,
      updateOne: async (_f, u) => void updates.push(u),
    },
  });
  try {
    const result = await cancelExpiredTransactionNow({ transactionId: ID }).catch((error) => ({ ok: false, error }));
    return { result, released, updates };
  } finally {
    runtime.restoreModels();
  }
}

test("à l'échéance : toute la réserve est rendue, l'événement part avec elle", async () => {
  const doc = document({ status: "pending_review" });
  const { released } = await expire(doc);
  assert.deepEqual(released, [[5000, "XOF"]]);
  assert.equal(doc.status, "cancelled");
  assert.equal(doc.reserveReleased, true);
  assert.deepEqual(events.map((e) => [e.name, e.payload.reason]), [["transaction.cancelled.v1", "AUTO_CANCELLED_EXPIRED"]]);
  // En revue : le destinataire n'avait jamais été prévenu.
  assert.deepEqual(notified, [["cancelled", true]]);
});

test("réserve impossible à rendre : la transaction reste ouverte et l'échec est noté", async () => {
  const doc = document();
  const { updates } = await expire(doc, { failRelease: true });
  assert.equal(doc.status, "pending");
  assert.equal(doc.saved, 0);
  assert.equal(events.length, 0);
  const failure = updates.find((u) => u.$set?.lastAutoCancelError);
  assert.match(failure.$set.lastAutoCancelError, /Réserve insuffisante/);
  assert.ok(failure.$set.autoCancelLockAt instanceof Date, "le verrou espace les essais");
});

/* ------------------------------------------------------- le verdict tardif */

test("le conflit est nommé, et rien d'autre ne l'est", () => {
  const cancelled = { status: "cancelled" };
  const confirmed = { status: "confirmed", fundsCaptured: true };
  assert.equal(lateVerdictConflict(cancelled, "SUCCESS"), "SUCCESS_AFTER_CLOSE");
  assert.equal(lateVerdictConflict({ status: "failed" }, "SUCCESS"), "SUCCESS_AFTER_CLOSE");
  assert.equal(lateVerdictConflict(confirmed, "FAILED"), "FAILURE_AFTER_SUCCESS");
  assert.equal(lateVerdictConflict(confirmed, "SUCCESS"), null);
  assert.equal(lateVerdictConflict(cancelled, "FAILED"), null);
  assert.equal(lateVerdictConflict({ status: "refunded", fundsCaptured: true }, "FAILED"), null);
});

async function settle(doc, payload) {
  alerts.length = 0;
  const query = { session: async () => doc, select: () => query, then: (r) => r(doc) };
  runtime.overrideModels({ Transaction: { findById: () => query, findOne: () => query } });
  try {
    return await settleExternalTransaction({ transactionId: ID, provider: "monerails", eventId: "evt-1", ...payload });
  } finally {
    runtime.restoreModels();
  }
}

test("payé après l'annulation : enregistré sur la transaction ET alerté, sans bouger d'argent", async () => {
  const doc = document({ status: "cancelled", reserveReleased: true });
  const out = await settle(doc, { providerStatus: "SUCCESS" });
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.reason, "SUCCESS_AFTER_CLOSE");
  assert.equal(out.body.ignored, undefined);
  assert.equal(doc.metadata.settlementConflict.type, "SUCCESS_AFTER_CLOSE");
  assert.equal(doc.metadata.settlementConflict.resolved, false);
  assert.equal(doc.status, "cancelled");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].transactionId, ID);
  assert.ok(alerts[0].consequence);
});

test("un second « en cours » n'est ni une erreur ni un conflit", async () => {
  const doc = document({ status: "processing" });
  const out = await settle(doc, { providerStatus: "PROCESSING" });
  assert.ok(out.statusCode < 300, String(out.statusCode));
  assert.equal(doc.status, "processing");
  assert.equal(alerts.length, 0);
});

/* ------------------------------------------------------------- les alertes */

test("une alerte ne transporte que des champs nommés, et l'e-mail est échappé", () => {
  const fields = realAlert.pickAlertFields({
    user: { _id: "u1", email: "a@b.c", phone: "+225", passwordHash: "x", kyc: { number: "123" } },
    type: "blacklist",
    reason: '<a href="https://faux">clic</a>',
    hits: [{ name: "Awa" }],
  });
  assert.deepEqual(Object.keys(fields).sort(), ["reason", "type", "userId"]);
  const html = realAlert.renderAlertHtml(fields, "Alerte");
  assert.doesNotMatch(html, /<a href/);
  assert.match(html, /&lt;a href=/);
});
