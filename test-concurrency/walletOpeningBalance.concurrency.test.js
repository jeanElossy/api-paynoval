"use strict";

/**
 * SOLDE D'OUVERTURE — sur une vraie base. Un solde posé à la main reçoit son
 * écriture UNE fois, le solde ne bouge pas, et le contrôle comptable se tait.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const H = require("./lib/harness");

const DEVISE = "XOF";
const users = [];
const txIds = [];
const REASON = "Solde de test posé à la main";

let e;
let ledgerService;
let opening;
let reconciliation;

before(async () => {
  e = await H.ouvrir();
  await H.verifierIndex();
  ledgerService = require("../src/services/ledgerService");
  opening = require("../src/services/ledger/walletOpeningBalance");
  reconciliation = require("../src/services/reconciliation/walletLedgerReconciliationService");
});

after(async () => {
  await e.LedgerEntry.collection.deleteMany({ reference: { $in: users.map((u) => opening.openingReference(String(u), DEVISE)) } });
  await H.nettoyer({ userIds: users, transactionIds: txIds });
  await H.fermer();
});

/** Un compte vide, dont on pose le solde en base (la faute), puis qui dépense normalement. */
async function handFunded(startAmount) {
  const user = new mongoose.Types.ObjectId();
  const tx = { _id: new mongoose.Types.ObjectId(), reference: `OPN-${user}`, flow: "PAYNOVAL_INTERNAL_TRANSFER", mode: "live" };
  users.push(user);
  txIds.push(tx._id);
  await ledgerService.creditReceiverFunds({ transaction: tx, receiverId: user, amount: 1, currency: DEVISE });
  await e.Wallet.collection.updateOne(
    { user, currency: DEVISE },
    { $inc: { amount: mongoose.Types.Decimal128.fromString(String(startAmount)), availableAmount: mongoose.Types.Decimal128.fromString(String(startAmount)) } }
  );
  const spend = { ...tx, _id: new mongoose.Types.ObjectId(), reference: `OPN2-${user}` };
  txIds.push(spend._id);
  await ledgerService.reserveSenderFunds({ transaction: spend, senderId: user, amount: 295000, currency: DEVISE });
  return { user, wallet: await e.Wallet.findOne({ user, currency: DEVISE }).lean() };
}

const verdictOf = (user) => reconciliation.reconcileOneWallet({ userId: user, currency: DEVISE });

test("huit lancements simultanés ⇒ une seule écriture, solde intact, écart fermé", async () => {
  const { user, wallet } = await handFunded(850000);
  assert.equal((await verdictOf(user)).verdict, "DRIFT");

  const r = await H.rafale(8, () => opening.postWalletOpening({ walletId: wallet._id, reason: REASON }));
  assert.equal(r.reussites.filter((x) => x.posted).length, 1, JSON.stringify([...r.parCause]));

  const entries = await e.LedgerEntry.find({ reference: opening.openingReference(String(user), DEVISE) }).lean();
  assert.deepEqual(entries.map((x) => [x.direction, Number(x.amount), x.entryType]).sort(), [
    ["CREDIT", 850000, "OPENING_BALANCE"],
    ["DEBIT", 850000, "OPENING_BALANCE"],
  ]);

  const after = await e.Wallet.findOne({ user, currency: DEVISE }).lean();
  assert.equal(String(after.availableAmount), String(wallet.availableAmount));
  assert.equal(String(after.amount), String(wallet.amount));
  assert.equal((await verdictOf(user)).verdict, "OK");
});

test("un second écart sur le même compte n'est pas couvert", async () => {
  const { user, wallet } = await handFunded(400000);
  assert.equal((await opening.postWalletOpening({ walletId: wallet._id, reason: REASON })).posted, true);

  const five = mongoose.Types.Decimal128.fromString("5000");
  await e.Wallet.collection.updateOne({ user, currency: DEVISE }, { $inc: { amount: five, availableAmount: five } });

  const out = await opening.postWalletOpening({ walletId: wallet._id, reason: REASON });
  assert.equal(out.posted, false);
  assert.match(out.reason, /déjà/);
  assert.equal((await verdictOf(user)).verdict, "DRIFT");
});

test("sans motif, rien n'est écrit", async () => {
  const { user, wallet } = await handFunded(400000);
  await assert.rejects(opening.postWalletOpening({ walletId: wallet._id, reason: "test" }), /Motif/);
  assert.equal((await verdictOf(user)).verdict, "DRIFT");
});
