"use strict";

/**
 * Refus du prestataire à la soumission : les fonds sont rendus (2026-12-12).
 *
 * Constaté (rapport d'audit) : `submitExternalExecution` passait la
 * transaction à `failed` sur un refus du prestataire SANS libérer la réserve,
 * et la réconciliation excluait `failed` de sa recherche de réserves
 * bloquées : argent bloqué en silence. Ce test échoue si la fonction partagée
 * cesse de rendre les fonds, si la soumission ne l'appelle plus dans sa
 * transaction (drapeaux d'origine remis à chaque passage), ou si la
 * réconciliation exclut de nouveau `failed` / `cancelled`.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { returnOutboundFundsOnFailure } = require("../src/services/transactions/shared/outboundFailureFunds");

const OUTBOUND = "PAYNOVAL_TO_MOBILEMONEY_PAYOUT";

function fakeLedger() {
  const calls = [];
  return {
    calls,
    releaseSenderReserve: async (args) => calls.push(["release", args.amount, args.currency]),
    refundSenderFunds: async (args) => calls.push(["refund", args.amount, args.currency]),
  };
}

const baseTx = (over = {}) => ({
  flow: OUTBOUND,
  sender: "u1",
  money: { source: { amount: 10100, currency: "XOF" } },
  fundsReserved: true,
  fundsCaptured: false,
  reserveReleased: false,
  ...over,
});

test("réserve tenue : libérée du montant brut, drapeaux posés", async () => {
  const ledger = fakeLedger();
  const tx = baseTx();
  const out = await returnOutboundFundsOnFailure({ tx, ledger });
  assert.deepEqual(out, { returned: true, kind: "release" });
  assert.deepEqual(ledger.calls, [["release", 10100, "XOF"]]);
  assert.equal(tx.reserveReleased, true);
  assert.ok(tx.reserveReleasedAt instanceof Date);
});

test("fonds déjà prélevés : remboursés", async () => {
  const ledger = fakeLedger();
  const out = await returnOutboundFundsOnFailure({ tx: baseTx({ fundsCaptured: true }), ledger });
  assert.equal(out.kind, "refund");
  assert.deepEqual(ledger.calls, [["refund", 10100, "XOF"]]);
});

test("rien de tenu, ou encaissement (dépôt) : aucun mouvement", async () => {
  const ledger = fakeLedger();
  assert.equal((await returnOutboundFundsOnFailure({ tx: baseTx({ reserveReleased: true }), ledger })).returned, false);
  assert.equal(
    (await returnOutboundFundsOnFailure({ tx: baseTx({ flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL" }), ledger })).reason,
    "NOT_OUTBOUND"
  );
  assert.deepEqual(ledger.calls, []);
});

test("devise ou montant illisible : refus 409, rien n'est rendu au hasard", async () => {
  const ledger = fakeLedger();
  await assert.rejects(returnOutboundFundsOnFailure({ tx: baseTx({ money: { source: { amount: 100 } } }), ledger }), /Devise/);
  await assert.rejects(returnOutboundFundsOnFailure({ tx: baseTx({ money: { source: { amount: 0, currency: "XOF" } } }), ledger }), /Montant/);
  assert.deepEqual(ledger.calls, []);
});

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// La soumission rend les fonds dans sa transaction : `submissionClaim.test.js`,
// qui l'exécute (rejeu compris) au lieu de lire son texte.

test("le règlement « échec » passe par la même fonction", () => {
  assert.match(read("src/controllers/externalSettlementController.js"), /await returnOutboundFundsOnFailure\(\{ tx, session \}\);/);
});

test("la réconciliation signale aussi les échecs et annulations à réserve jamais libérée", () => {
  const { stuckReservationQuery } = require("../src/services/reconciliation/transactionReconciliationService");
  const [{ status }] = stuckReservationQuery().$or;
  assert.ok(status.$nin.includes("completed"));
  assert.equal(status.$nin.includes("failed") || status.$nin.includes("cancelled"), false);
});
