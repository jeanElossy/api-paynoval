"use strict";

/**
 * RENDRE UNE RÉSERVE BLOQUÉE — sur une vraie base.
 *
 * `test/stuckReserves.test.js` prouve la décision. Ici : l'argent. Dix
 * lancements simultanés ne le rendent qu'une fois, le portefeuille et le grand
 * livre restent d'accord, et un cas douteux n'est pas touché.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const H = require("./lib/harness");

const DEVISE = "XOF";
const MODE = "live";
const users = [];
const txIds = [];

let ledgerService;
let repair;
let reconciliation;
let Transaction;

before(async () => {
  const e = await H.ouvrir();
  await H.verifierIndex();
  ledgerService = require("../src/services/ledgerService");
  repair = require("../src/services/transactions/stuckReserveRepair");
  reconciliation = require("../src/services/reconciliation/walletLedgerReconciliationService");
  Transaction = require("../src/models/Transaction")(e.txConn);
});

after(async () => {
  await Transaction.collection.deleteMany({ _id: { $in: txIds } });
  const e = await H.ouvrir();
  await e.usersConn.collection("users").deleteMany({ _id: { $in: users } });
  await e.txConn.collection("domain_events").deleteMany({ aggregateId: { $in: txIds.map(String) } });
  await H.nettoyer({ userIds: users, transactionIds: txIds });
  await H.fermer();
});

const dec = (n) => mongoose.Types.Decimal128.fromString(String(n));

/** Un client crédité de 10 000, dont `amount` est resté réservé derrière une transaction close. */
async function blocked({ amount = 4000, status = "cancelled", metadata = null, fields = {} } = {}) {
  const sender = new mongoose.Types.ObjectId();
  const credit = { _id: new mongoose.Types.ObjectId(), reference: `SRC-${sender}`, flow: "PAYNOVAL_INTERNAL_TRANSFER", mode: MODE };
  const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
  const tx = {
    _id: new mongoose.Types.ObjectId(),
    reference: `SRR-${new mongoose.Types.ObjectId()}`,
    mode: MODE,
    flow: "PAYNOVAL_INTERNAL_TRANSFER",
    provider: "paynoval",
    status,
    sender,
    receiver: new mongoose.Types.ObjectId(),
    userId: sender,
    amount: dec(amount),
    amountSource: dec(amount),
    currency: DEVISE,
    currencySource: DEVISE,
    money: { source: { amount, currency: DEVISE } },
    fundsReserved: true,
    fundsReservedAt: old,
    createdAt: old,
    updatedAt: old,
    metadata,
    ...fields,
  };
  users.push(sender);
  txIds.push(credit._id, tx._id);
  // Sans compte client, personne à prévenir : la notification ne partirait pas.
  await (await H.ouvrir()).usersConn.collection("users").insertOne({ _id: sender, fullName: "Client Essai", mode: MODE });

  await ledgerService.creditReceiverFunds({ transaction: credit, receiverId: sender, amount: 10000, currency: DEVISE });
  await ledgerService.reserveSenderFunds({ transaction: tx, senderId: sender, amount, currency: DEVISE });
  await Transaction.collection.insertOne(tx);
  return { tx, sender };
}

const walletOf = async (user) => {
  const e = await H.ouvrir();
  const w = await e.Wallet.findOne({ user, currency: DEVISE }).lean();
  return { available: Number(w.availableAmount), reserved: Number(w.reservedAmount), total: Number(w.amount) };
};

test("dix lancements simultanés ⇒ l'argent est rendu UNE fois, comptes d'accord", async () => {
  const { tx, sender } = await blocked();
  assert.deepEqual(await walletOf(sender), { available: 6000, reserved: 4000, total: 10000 });

  const plan = await repair.planStuckReserves();
  assert.equal(plan.find((p) => String(p.tx._id) === String(tx._id))?.action, "release");

  const r = await H.rafale(10, () => repair.releaseStuckReserve(tx._id));
  assert.equal(r.reussites.filter((x) => x.released).length, 1, JSON.stringify([...r.parCause]));

  assert.deepEqual(await walletOf(sender), { available: 10000, reserved: 0, total: 10000 });

  const e = await H.ouvrir();
  const entries = await e.LedgerEntry.find({ transactionId: tx._id }).lean();
  assert.deepEqual(entries.map((x) => x.entryType).sort(), ["RESERVE", "RESERVE", "RESERVE_RELEASE", "RESERVE_RELEASE"]);
  await H.assertBalanceFerme({ transactionId: { $in: txIds } }, "après la réparation");
  assert.equal((await reconciliation.reconcileOneWallet({ userId: sender, currency: DEVISE })).verdict, "OK");

  const saved = await Transaction.findById(tx._id).select("+metadata").lean();
  assert.equal(saved.reserveReleased, true);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.metadata.reserveRepair.amount, 4000);

  // Le client avait reçu l'annulation sans son argent : il est prévenu, une fois.
  const notices = await e.txConn.collection("domain_events").find({ aggregateId: String(tx._id) }).toArray();
  assert.equal(notices.length, 1, JSON.stringify(notices.map((n) => n.name)));
  assert.match(JSON.stringify(notices[0].payload), /refunded/);
  assert.match(JSON.stringify(notices[0].payload), new RegExp(String(sender)));

  assert.equal((await repair.planStuckReserves()).some((p) => String(p.tx._id) === String(tx._id)), false);
});

test("partie chez le prestataire sans refus écrit ⇒ rien n'est rendu", async () => {
  const { tx, sender } = await blocked({ status: "failed", metadata: { execution: { submittedAt: "2026-12-01" } } });

  const step = (await repair.planStuckReserves()).find((p) => String(p.tx._id) === String(tx._id));
  assert.equal(step.action, "review");
  assert.equal((await repair.releaseStuckReserve(tx._id)).released, false);
  assert.deepEqual(await walletOf(sender), { available: 6000, reserved: 4000, total: 10000 });
});

test("un envoi en attente dans ses 7 jours n'est même pas retenu", async () => {
  const { tx } = await blocked({ status: "pending" });
  await Transaction.collection.updateOne(
    { _id: tx._id },
    { $set: { autoCancelAt: new Date(Date.now() + 24 * 3600 * 1000) } }
  );
  assert.equal((await repair.planStuckReserves()).some((p) => String(p.tx._id) === String(tx._id)), false);
});

test("un envoi arrivé à échéance rend l'argent AVANT d'être annulé", async () => {
  const autoCancel = require("../src/services/transactionAutoCancelService");

  for (const flow of ["PAYNOVAL_INTERNAL_TRANSFER", "PAYNOVAL_TO_MOBILEMONEY_PAYOUT"]) {
    const { tx, sender } = await blocked({ status: "pending" });
    await Transaction.collection.updateOne({ _id: tx._id }, { $set: { flow, autoCancelAt: new Date(Date.now() - 1000) } });

    await autoCancel.cancelExpiredTransactionNow({ transactionId: tx._id });

    const saved = await Transaction.findById(tx._id).lean();
    assert.equal(saved.status, "cancelled", flow);
    assert.equal(saved.reserveReleased, true, flow);
    assert.deepEqual(await walletOf(sender), { available: 10000, reserved: 0, total: 10000 }, flow);
  }
});

test("le modèle refuse d'enregistrer une annulation qui garde l'argent", async () => {
  const { tx, sender } = await blocked({ status: "pending" });
  const doc = await Transaction.findById(tx._id);
  doc.status = "cancelled";

  await assert.rejects(doc.save(), { code: "FUNDS_STILL_HELD" });
  assert.equal((await Transaction.findById(tx._id).lean()).status, "pending");
  assert.deepEqual(await walletOf(sender), { available: 6000, reserved: 4000, total: 10000 });
});

test("l'état relu aujourd'hui, pas celui du dernier contrôle", async () => {
  const [ready, doubt] = [await blocked(), await blocked({ metadata: { execution: { submittedAt: "2026-12-01" } } })];
  const rows = [
    { type: "STUCK_RESERVATION", transactionId: ready.tx._id, status: "cancelled" },
    { type: "STUCK_RESERVATION", transactionId: String(doubt.tx._id), status: "cancelled" },
    { type: "WALLET_LEDGER_TOTAL_DRIFT", walletId: "w" },
  ];
  const codes = async () => (await repair.withLiveRepair(rows)).map((row) => row.repair?.code);
  assert.deepEqual(await codes(), ["READY", "PROVIDER_UNCONFIRMED", undefined]);
  assert.equal((await repair.withLiveRepair(rows))[0].currency, DEVISE, "un vieux passage n'a pas noté la devise");

  const refused = await repair.releaseStuckReserve(doubt.tx._id);
  assert.deepEqual([refused.released, refused.code], [false, "PROVIDER_UNCONFIRMED"]);
  assert.equal((await repair.releaseStuckReserve(ready.tx._id)).released, true);
  assert.deepEqual(await codes(), ["RETURNED", "PROVIDER_UNCONFIRMED", undefined]);
});

test("un transfert mobile money annulé avant son départ est rendu, sans destinataire PayNoval", async () => {
  const { tx, sender } = await blocked({
    metadata: { provider: "wave" },
    fields: {
      reference: `PNV-EXT-${Date.now()}`,
      flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
      operationKind: "transfer",
      operationType: "TRANSFER",
      provider: "mobilemoney",
      destination: "mobilemoney",
      funds: "paynoval",
      receiver: null,
      providerReference: null,
      providerStatus: "AWAITING_RECIPIENT_CLAIM",
      autoCancelledAt: new Date(),
    },
  });
  assert.equal((await repair.releaseStuckReserve(tx._id)).released, true);
  assert.deepEqual(await walletOf(sender), { available: 10000, reserved: 0, total: 10000 });
  const saved = await Transaction.findById(tx._id).lean();
  assert.equal(saved.metadata.provider, "wave", "le reste du dossier est gardé");
});

/** Un envoi mobile money remis à Monerails, puis annulé sans réponse. */
const sentOut = () =>
  blocked({
    metadata: { execution: { submittedAt: "2026-12-15T16:15:00Z", providerResponse: { ok: true, provider: "monerails" } } },
    fields: { flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", provider: "mobilemoney", receiver: null },
  });

test("parti chez le prestataire : sa réponse décide, et dix clics ne rendent qu'une fois", async () => {
  const { tx, sender } = await sentOut();
  for (const verdict of ["PAID", "PENDING", "UNREACHABLE", "UNCLEAR"]) {
    const out = await repair.releaseStuckReserve(tx._id, { ask: async () => verdict });
    assert.deepEqual([out.released, out.code], [false, `PROVIDER_${verdict}`]);
  }
  assert.deepEqual(await walletOf(sender), { available: 6000, reserved: 4000, total: 10000 });

  const r = await H.rafale(10, () => repair.releaseStuckReserve(tx._id, { ask: async () => "NOT_SENT" }));
  assert.equal(r.reussites.filter((x) => x.released).length, 1, JSON.stringify([...r.parCause]));
  assert.deepEqual(await walletOf(sender), { available: 10000, reserved: 0, total: 10000 });
  assert.match((await Transaction.findById(tx._id).lean()).metadata.reserveRepair.proof, /inconnu du prestataire/);
});

test("l'envoi change pendant la question ⇒ la réponse ne vaut plus, rien n'est rendu", async () => {
  const { tx, sender } = await sentOut();
  const ask = async () => {
    await Transaction.collection.updateOne({ _id: tx._id }, { $set: { providerReference: "po_nouveau" } });
    return "NOT_SENT";
  };
  assert.deepEqual((await repair.releaseStuckReserve(tx._id, { ask })).released, false);
  assert.deepEqual(await walletOf(sender), { available: 6000, reserved: 4000, total: 10000 });
});
