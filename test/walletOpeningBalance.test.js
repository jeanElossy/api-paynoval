"use strict";

/** Ce que l'outil accepte de reprendre, et ce qu'il refuse. Aucune connexion. */

const test = require("node:test");
const assert = require("node:assert/strict");

const { decideOpening } = require("../src/services/ledger/walletOpeningBalance");
const { reconcileWallet } = require("../src/services/ledger/walletLedgerReconciliation");

const USER = "64b000000000000000000001";
const wallet = (fields) => ({ _id: "w", user: USER, currency: "XOF", ...fields });
const entry = (account, direction, amount) => ({ accountId: `${account}:${USER}:XOF`, direction, amount: String(amount), status: "POSTED" });

/** 355 000 sortis, dont 295 000 réservés : les chiffres constatés le 2026-12-25. */
const ENTRIES = [
  entry("user_wallet", "DEBIT", 295000),
  entry("system_reserve", "CREDIT", 295000),
  entry("user_wallet", "DEBIT", 60000),
];
const judge = (fields, entries = ENTRIES, options) => decideOpening(reconcileWallet({ wallet: wallet(fields), entries }), options);

test("solde de départ posé sans écriture ⇒ l'écart exact est repris", () => {
  const decision = judge({ availableAmount: "495000", reservedAmount: "295000", amount: "790000" });
  assert.equal(decision.action, "open");
  assert.equal(Number(decision.amount), 850000);
});

test("portefeuille d'accord ⇒ rien à faire", () => {
  assert.equal(judge({ availableAmount: "0", reservedAmount: "0", amount: "0" }, []).action, "none");
});

test("tout autre écart ⇒ à examiner, jamais couvert", () => {
  const start = { availableAmount: "495000", reservedAmount: "295000", amount: "790000" };
  const cases = {
    "argent manquant": judge({ availableAmount: "-400000", reservedAmount: "295000", amount: "-105000" }),
    "réserve en désaccord": judge({ availableAmount: "495000", reservedAmount: "290000", amount: "785000" }),
    "total incohérent": judge({ ...start, amount: "700000" }),
    "montant illisible": judge({ ...start, availableAmount: "abc" }),
    "déjà repris": judge(start, ENTRIES, { alreadyOpened: true }),
  };
  for (const [name, decision] of Object.entries(cases)) assert.equal(decision.action, "review", name);
});
