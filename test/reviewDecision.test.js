"use strict";

/**
 * LA DÉCISION DE L'ÉQUIPE AGIT SUR LE VIREMENT (2026-12-24)
 *
 * Défauts couverts : un virement « à revoir » pouvait être confirmé ou envoyé au
 * prestataire pendant la revue ; approuver ne débloquait rien ; refuser gardait
 * l'argent réservé. Le vrai service est exécuté sur un monde en mémoire.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { decideReview, REJECTED_REASON } = require("../src/services/risk/reviewDecision");
const { releaseHeldReserve } = require("../src/services/transactions/shared/heldReserve");
const { canTransition } = require("../src/services/transactionStateMachine");

const ID = "64b000000000000000000001";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const DEADLINE = new Date("2026-12-31T12:00:00.000Z");

function world({ tx = {}, caseStatus = "awaiting_operator", failSubmit = false, failRelease = null } = {}) {
  const calls = [];
  const doc = {
    _id: ID,
    reference: "PNV-1",
    status: "pending_review",
    flow: "PAYNOVAL_INTERNAL_TRANSFER",
    provider: "paynoval",
    mode: "live",
    sender: "64b0000000000000000000aa",
    amount: 5000,
    senderCurrencySymbol: "XOF",
    providerStatus: "FUNDS_RESERVED",
    fundsReserved: true,
    reserveReleased: false,
    metadata: { keep: 1 },
    async save() {
      calls.push(["save", this.status]);
    },
    ...tx,
  };
  const reviewCase = { status: caseStatus };

  const deps = {
    logger: { error: (m, d) => calls.push(["error", d?.marqueur]) },
    Transaction: { findById: (id) => ({ session: async () => (id === ID ? doc : null) }) },
    ReviewCase: {
      async updateOne(filter, update) {
        if (!filter.status.$in.includes(reviewCase.status)) return { modifiedCount: 0 };
        Object.assign(reviewCase, update.$set);
        return { modifiedCount: 1 };
      },
      exists: () => ({ session: async () => (reviewCase.status ? { _id: "case" } : null) }),
    },
    startTxSession: async () => ({ endSession() {} }),
    runInTransaction: async (session, fn) => fn(session),
    maybeSessionOpts: () => ({}),
    logTransaction: async (entry) => calls.push(["audit", entry.type, entry.details.operatorId]),
    releaseHeldReserve: (args) =>
      releaseHeldReserve({
        ...args,
        ledger: {
          async releaseSenderReserve({ amount, currency }) {
            if (failRelease) throw failRelease;
            calls.push(["release", amount, currency]);
          },
        },
      }),
    buildAutoCancelAt: () => DEADLINE,
    notify: async (_tx, status, _s, _c, options) => calls.push(["notify", status, options?.senderOnly === true]),
    publish: async (event) => calls.push(["publish", event.name, event.payload.reason]),
    restorePromotion: async (p) => calls.push(["promotion", p.redemptionId]),
    extendClaim: async ({ expiresAt }) => calls.push(["extendClaim", expiresAt]),
    sendClaimLink: async () => (calls.push(["sendClaimLink"]), { sent: true }),
    submit: async () => {
      if (failSubmit) throw new Error("réseau");
      calls.push(["submit"]);
      return { status: "processing" };
    },
  };

  const decide = (decision, extra = {}) =>
    decideReview({ transactionId: ID, decision, operatorId: "staff-1", now: NOW, deps, ...extra });

  return { calls, doc, reviewCase, decide, has: (name) => calls.some((c) => c[0] === name) };
}

test("un virement en revue ne peut ni être confirmé ni partir chez le prestataire", () => {
  assert.equal(canTransition("pending_review", "confirmed"), false);
  assert.equal(canTransition("pending_review", "processing"), false);
  assert.equal(canTransition("pending_review", "pending"), true);
});

test("approuver un virement interne le rend confirmable, délai remis à neuf", async () => {
  const w = world();
  const out = await w.decide("approved");

  assert.equal(w.doc.status, "pending");
  assert.equal(w.doc.autoCancelAt, DEADLINE);
  assert.equal(w.reviewCase.status, "approved");
  assert.equal(w.reviewCase.decidedBy, "staff-1");
  assert.deepEqual(w.calls.find((c) => c[0] === "notify"), ["notify", "review_approved", false]);
  assert.equal(w.has("submit"), false, "un virement interne attend son destinataire");
  assert.equal(w.has("release"), false);
  assert.equal(out.status, "pending");
});

test("approuver un retrait l'envoie au prestataire, après l'écriture de la décision", async () => {
  const w = world({ tx: { flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" } });
  const out = await w.decide("approved");

  assert.ok(w.calls.findIndex((c) => c[0] === "submit") > w.calls.findIndex((c) => c[0] === "save"));
  assert.equal(out.status, "processing");
});

test("approuver un transfert vers un tiers envoie son lien, jamais l'argent", async () => {
  const w = world({ tx: { flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", providerStatus: "AWAITING_RECIPIENT_CLAIM" } });
  const out = await w.decide("approved");

  assert.equal(out.claimLinkSent, true);
  assert.deepEqual(w.calls.find((c) => c[0] === "extendClaim"), ["extendClaim", DEADLINE]);
  assert.equal(w.has("submit"), false);
});

test("un envoi qui échoue après l'approbation se dit, et la décision reste acquise", async () => {
  const w = world({ tx: { flow: "PAYNOVAL_TO_CARD_PAYOUT" }, failSubmit: true });
  const out = await w.decide("approved");

  assert.equal(out.resumeFailed, true);
  assert.equal(w.doc.status, "pending");
  assert.ok(w.calls.some((c) => c[0] === "error" && c[1] === "REVIEW_RESUME_FAILED"));
});

test("refuser rend TOUTE la réserve, sans frais, avec un motif qui ne dit rien de la règle", async () => {
  const w = world({ tx: { promotion: { redemptionId: "r1" } } });
  await w.decide("rejected", { note: "score 72, liste PEP" });

  assert.deepEqual(w.calls.find((c) => c[0] === "release"), ["release", 5000, "XOF"]);
  assert.equal(w.doc.status, "cancelled");
  assert.equal(w.doc.reserveReleased, true);
  assert.equal(w.doc.cancellationFee, 0);
  assert.equal(w.doc.cancelReason, REJECTED_REASON);
  assert.doesNotMatch(JSON.stringify(w.doc), /score 72|PEP|staff-1/);
  assert.deepEqual(w.calls.find((c) => c[0] === "notify"), ["notify", "cancelled", true]);
  assert.deepEqual(w.calls.find((c) => c[0] === "publish"), ["publish", "transaction.cancelled.v1", "REJECTED_BY_REVIEW"]);
  assert.ok(w.has("promotion"));
  assert.deepEqual(w.calls.find((c) => c[0] === "audit"), ["audit", "review_rejected", "staff-1"]);
});

test("si la réserve ne peut pas être rendue, la transaction n'est PAS annulée", async () => {
  const w = world({ failRelease: new Error("Réserve insuffisante") });
  await assert.rejects(w.decide("rejected"), /insuffisante/);
  assert.equal(w.doc.status, "pending_review");
  assert.equal(w.has("save"), false);
});

test("une seconde décision est refusée, l'auteur de la première reste", async () => {
  const w = world({ caseStatus: "approved" });
  await assert.rejects(w.decide("rejected", { operatorId: "staff-2" }), { status: 409, code: "REVIEW_ALREADY_DECIDED" });
  assert.equal(w.has("release"), false);
});

test("sans dossier, la transaction se décide quand même", async () => {
  const w = world({ caseStatus: null });
  await w.decide("rejected");
  assert.equal(w.doc.status, "cancelled");
  assert.equal(w.has("release"), true);
});

test("un dossier échu reste décidable tant que l'argent attend", async () => {
  const w = world({ caseStatus: "expired" });
  await w.decide("rejected");
  assert.equal(w.doc.status, "cancelled");
});

test("décider d'une transaction déjà close est refusé, sans toucher au dossier", async () => {
  const w = world({ tx: { status: "cancelled" } });
  await assert.rejects(w.decide("approved"), { status: 409, code: "TRANSACTION_NOT_UNDER_REVIEW" });
  assert.equal(w.reviewCase.status, "awaiting_operator");
});

test("décision sans auteur, inventée ou sur un identifiant douteux : refusée", async () => {
  const w = world();
  await assert.rejects(w.decide("approved", { operatorId: " " }), { status: 400 });
  await assert.rejects(w.decide("peut_etre"), { status: 400 });
  await assert.rejects(w.decide("approved", { transactionId: { $ne: null } }), { status: 400 });
  assert.deepEqual(w.calls, []);
});

test("la note d'opérateur est bornée", async () => {
  const w = world();
  await w.decide("approved", { note: "x".repeat(5000) });
  assert.equal(w.reviewCase.operatorNote.length, 2000);
});
