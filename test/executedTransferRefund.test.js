"use strict";

/**
 * REMBOURSEMENT D'UN VIREMENT EXÉCUTÉ (2026-12-24)
 *
 * Défauts couverts : PayNoval gardait ses frais ; le montant repris à la
 * trésorerie venait de la requête ; ni notification ni trace. Les vraies
 * écritures sont produites sur un grand livre en mémoire, puis sommées.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const session = { inTransaction: () => false, endSession() {} };
db.getTxConn = () => ({ readyState: 1, models: {}, startSession: async () => session });
db.getUsersConn = () => ({ readyState: 1, models: {} });

const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const entries = [];
const wallets = new Map();
const move = (key, delta) => wallets.set(key, Math.round(((wallets.get(key) || 0) + delta) * 100) / 100);
let receiverBalance = Infinity;

stub("../src/models/LedgerEntry", () => ({
  insertMany: async (docs) => {
    const created = docs.map((d, i) => ({ _id: `e${entries.length + i}`, ...d }));
    entries.push(...created);
    return created;
  },
  find: (filter) => {
    const rows = entries.filter(
      (e) =>
        e.accountType === filter.accountType &&
        e.direction === filter.direction &&
        filter.entryType.$in.includes(e.entryType)
    );
    return { session: () => ({ lean: async () => rows }) };
  },
}));
stub("../src/models/TxWalletBalance", () => ({
  reserve: async () => {},
  captureReserve: async () => {},
  releaseReserve: async () => {},
  credit: async (user, cur, amt) => move(`${user}:${cur}`, amt),
  debit: async (user, cur, amt) => {
    if (amt > receiverBalance) throw Object.assign(new Error("Solde insuffisant"), { code: "INSUFFICIENT_FUNDS" });
    move(`${user}:${cur}`, -amt);
  },
}));
stub("../src/models/TxSystemBalance", () => ({
  credit: async (_id, type, cur, amt) => move(`${type}:${cur}`, amt),
  debit: async (_id, type, cur, amt) => move(`${type}:${cur}`, -amt),
}));

for (const key of ["FEES_TREASURY_USER_ID", "FX_MARGIN_TREASURY_USER_ID"]) {
  process.env[key] = process.env[key] || "64b0000000000000000000f1";
}

const ledger = require("../src/services/ledgerService");
const { refundExecutedTransfer, isRefundableTransfer } = require("../src/services/refunds/executedTransferRefund");

const SENDER = "64b0000000000000000000aa";
const RECEIVER = "64b0000000000000000000bb";

const transfer = (over = {}) => ({
  _id: "64b000000000000000000001",
  reference: "PNV-1",
  flow: "PAYNOVAL_INTERNAL_TRANSFER",
  status: "confirmed",
  mode: "live",
  sender: SENDER,
  receiver: RECEIVER,
  amount: 100,
  senderCurrencySymbol: "EUR",
  localAmount: 64000,
  localCurrencySymbol: "XOF",
  fundsCaptured: true,
  beneficiaryCredited: true,
  pricingSnapshot: {
    request: { fromCurrency: "EUR", toCurrency: "XOF" },
    result: {
      fee: 2,
      feeRevenue: { amount: 2, sourceCurrency: "EUR", amountInTreasuryCurrency: 3, treasuryCurrency: "CAD", conversionRateToTreasury: 1.5 },
    },
  },
  metadata: {},
  saves: 0,
  async save() {
    this.saves += 1;
  },
  ...over,
});

function reset() {
  entries.length = 0;
  wallets.clear();
  receiverBalance = Infinity;
}

/** Joue la confirmation (crédit + frais), comme le ferait le moteur. */
async function settled(over) {
  reset();
  const tx = transfer(over);
  await ledger.creditReceiverFunds({ transaction: tx, receiverId: RECEIVER, amount: 64000, currency: "XOF" });
  await ledger.creditTreasuryRevenue({ transaction: tx, pricingSnapshot: tx.pricingSnapshot });
  return tx;
}

function refund(tx, out = { events: [], notified: [] }) {
  const deps = {
    debitReceiverFunds: ledger.debitReceiverFunds,
    reverseTreasuryRevenue: ledger.reverseTreasuryRevenue,
    refundSenderFunds: ledger.refundSenderFunds,
    publishDomainEvent: async (e) => out.events.push(e.name),
    notifyTransactionEvent: async (_t, s) => out.notified.push(s),
    isReferralEligibleMode: (m) => m !== "sandbox",
  };
  return refundExecutedTransfer({ tx, refundRequestId: "req-1", reason: "erreur du client", deps }).then((r) => ({ ...out, ...r }));
}

/** Somme signée par compte de compensation, écritures de remboursement comprises. */
function clearing(currency) {
  return entries
    .filter((e) => e.accountType === "SYSTEM_CLEARING" && e.currency === currency)
    .reduce((sum, e) => sum + (e.direction === "CREDIT" ? 1 : -1) * Number(e.amount.toString()), 0);
}

test("tout le monde est remis à zéro, trésorerie comprise", async () => {
  const tx = await settled();
  assert.equal([...wallets.entries()].find(([k]) => k.includes("FEES_TREASURY"))[1], 3);

  const out = await refund(tx);

  assert.equal(wallets.get(`${RECEIVER}:XOF`), 0);
  assert.equal(wallets.get(`${SENDER}:EUR`), 100);
  assert.equal([...wallets.entries()].find(([k]) => k.includes("FEES_TREASURY"))[1], 0);
  assert.equal(clearing("CAD"), 0, "la compensation ne reste pas à découvert des frais");
  assert.equal(clearing("XOF"), 0);
  assert.equal(tx.status, "refunded");
  assert.deepEqual(out.events, ["transaction.refunded.v1", "referral.activity.reversed.v1"]);
  assert.deepEqual(out.notified, ["refunded"]);
});

test("chaque écriture du remboursement porte une clé : il ne passe pas deux fois", async () => {
  const tx = await settled();
  const before = entries.length;
  await refund(tx);
  const written = entries.slice(before);
  assert.equal(written.length, 6);
  assert.ok(written.every((e) => typeof e.dedupKey === "string"));
  assert.equal(new Set(written.map((e) => e.dedupKey)).size, written.length);
});

test("le destinataire a dépensé l'argent : rien ne bouge, et le motif est clair", async () => {
  const tx = await settled();
  receiverBalance = 10;
  await assert.rejects(refund(tx), { status: 409, code: "RECIPIENT_FUNDS_UNAVAILABLE" });
  assert.equal(wallets.get(`${SENDER}:EUR`), undefined);
  assert.equal(tx.status, "confirmed");
  assert.equal(tx.saves, 0);
});

test("frais encaissés mais absents du grand livre : on s'arrête", async () => {
  const tx = await settled();
  for (let i = entries.length - 1; i >= 0; i -= 1) if (entries[i].entryType === "FEE_REVENUE") entries.splice(i, 1);
  await assert.rejects(refund(tx), { code: "TREASURY_REVENUE_UNREADABLE" });
  assert.equal(tx.status, "confirmed");
});

test("seul un virement interne réglé se rembourse", () => {
  assert.equal(isRefundableTransfer(transfer()), true);
  assert.equal(isRefundableTransfer(transfer({ status: "pending" })), false);
  assert.equal(isRefundableTransfer(transfer({ status: "refunded" })), false);
  assert.equal(isRefundableTransfer(transfer({ flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" })), false);
  assert.equal(isRefundableTransfer(transfer({ beneficiaryCredited: false })), false);
});

test("toute écriture d'audit porte un type que le modèle accepte", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = path.join(__dirname, "../src");
  const types = [...fs.readFileSync(path.join(src, "models/AMLLog.js"), "utf8").split("Object.freeze([")[1].split("])")[0].matchAll(/"(\w+)"/g)].map((m) => m[1]);

  for (const file of fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith(".js"))) {
    const code = fs.readFileSync(path.join(src, file), "utf8");
    for (const [, body] of code.matchAll(/(?:logTransaction|afterCommit)\(\{([\s\S]{0,260}?)(?:amount|provider)/g)) {
      const literal = body.match(/\btype:\s*"(\w+)"/);
      if (literal) assert.ok(types.includes(literal[1]), `${file} : « ${literal[1]} » serait refusé, trace perdue`);
    }
  }
});
