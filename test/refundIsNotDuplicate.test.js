"use strict";

/**
 * RAPPROCHEMENT : un remboursement normal n'est pas un doublon (2026-12-24).
 *
 * Il rend le montant puis les frais : deux `REVERSAL` par le même compte de
 * passage. Sans la clé du mouvement, chaque remboursement déclenchait l'alerte.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
db.getTxConn = () => ({ readyState: 1, models: {} });
db.getUsersConn = () => ({ readyState: 1, models: {} });

const { analyserTransaction, ANOMALIES } = require("../src/services/reconciliation/transactionReconciliationService");

const tx = { _id: "t1", status: "refunded", flow: "PAYNOVAL_INTERNAL_TRANSFER", fundsCaptured: true, beneficiaryCredited: true };
const entry = (direction, accountId, amount, dedupKey) => ({ direction, accountId, accountType: "X", entryType: "REVERSAL", amount, currency: "XOF", dedupKey });
const duplicates = (own) => analyserTransaction(tx, own).filter((a) => a.type === ANOMALIES.DUPLICATE_LEDGER_ENTRY);

const refund = [
  entry("DEBIT", "user_wallet:v", 9900, "t1|debitReceiverFunds|0"),
  entry("CREDIT", "system_clearing:XOF", 9900, "t1|debitReceiverFunds|1"),
  entry("DEBIT", "treasury:fees", 100, "t1|reverseTreasuryRevenue:FEE_REVENUE|0"),
  entry("CREDIT", "system_clearing:XOF", 100, "t1|reverseTreasuryRevenue:FEE_REVENUE|1"),
];

test("un remboursement complet ne sonne pas", () => {
  assert.deepEqual(duplicates(refund), []);
});

test("un vrai rejeu sonne toujours, avec ou sans clé de mouvement", () => {
  assert.equal(duplicates([...refund, ...refund]).length, 4);

  const legacy = refund.slice(0, 2).map(({ dedupKey: _ignored, ...rest }) => rest);
  assert.equal(duplicates([...legacy, ...legacy]).length, 2);
});
