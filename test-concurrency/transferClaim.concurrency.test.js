"use strict";

/**
 * RÉCLAMATION AVEC LE CODE DU SMS DU LIEN (2026-12-27) — sur une vraie base.
 *
 * `test/claimCodeInLinkSms.test.js` prouve les règles avec une base remplacée.
 * Ici : le vrai schéma garde bien l'empreinte du code (et ne la rend jamais
 * sans la demander), et des soumissions simultanées ne versent qu'une fois.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const H = require("./lib/harness");

function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const sent = [];
const payouts = [];
const txIds = [];
let service;
let Claim;
let Transaction;

before(async () => {
  const e = await H.ouvrir();
  stub("../src/services/transferClaims/claimSms", {
    sendClaimLink: async (message) => (sent.push(message), { sent: true, codeIncluded: true }),
    sendClaimCode: async () => ({ sent: true }),
    buildClaimLink: (token) => token,
    claimLinkBase: () => "x",
  });
  stub("../src/services/transactions/handlers/submitExternalExecution", {
    submitExternalExecution: async ({ transactionId }) => (payouts.push(transactionId), { status: "processing" }),
  });
  service = require("../src/services/transferClaims/claimService");
  Claim = require("../src/models/TransferClaim")(e.txConn);
  Transaction = require("../src/models/Transaction")(e.txConn);
});

after(async () => {
  await Transaction.collection.deleteMany({ _id: { $in: txIds } });
  await Claim.collection.deleteMany({ transaction: { $in: txIds } });
  await H.fermer();
});

/** Un transfert en attente de son destinataire, lien et code envoyés. */
async function waiting() {
  const { hashSecurityAnswer } = require("../src/services/transactions/shared/helpers");
  const tx = {
    _id: new mongoose.Types.ObjectId(),
    reference: `CLM-${new mongoose.Types.ObjectId()}`,
    mode: "live",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    status: "pending",
    providerStatus: "AWAITING_RECIPIENT_CLAIM",
    sender: new mongoose.Types.ObjectId(),
    senderName: "Awa Koné",
    amountTarget: mongoose.Types.Decimal128.fromString("10000"),
    currencyTarget: "XOF",
    fundsReserved: true,
    reserveReleased: false,
    securityQuestion: "Couleur ?",
    securityAnswerHash: hashSecurityAnswer("bleu"),
    autoCancelAt: new Date(Date.now() + 24 * 3600 * 1000),
  };
  txIds.push(tx._id);
  await Transaction.collection.insertOne(tx);
  const token = await service.createClaim({ tx, recipientPhoneE164: "+2250700000001" });
  await service.sendLinkAfterCommit({ tx, token, recipientPhoneE164: "+2250700000001", senderName: tx.senderName });
  return { tx, token, code: sent.at(-1).code };
}

test("le vrai schéma garde l'empreinte du code, et ne la rend que si on la demande", async () => {
  const { tx, token, code } = await waiting();
  const plain = await Claim.findOne({ transaction: tx._id }).lean();
  assert.equal("linkCodeHash" in plain, false);
  assert.ok(plain.linkCodeSentAt instanceof Date);
  const raw = await Claim.collection.findOne({ transaction: tx._id });
  assert.ok(raw.linkCodeHash);
  assert.equal(JSON.stringify(raw).includes(code), false, "aucun code en clair");
  assert.equal((await service.inspect(token)).codeInLinkSms, true);
});

test("dix soumissions simultanées du bon code : UN versement", async () => {
  const { tx, token, code } = await waiting();
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => service.claim({ token, code, answer: "bleu" })));
  assert.equal(results.filter((r) => r.status === "fulfilled" && r.value.claimed).length, 1);
  assert.deepEqual(payouts.filter((id) => id === String(tx._id)).length, 1);
  assert.equal((await Transaction.collection.findOne({ _id: tx._id })).providerStatus, "CLAIMED_BY_RECIPIENT");
  assert.equal((await Claim.collection.findOne({ transaction: tx._id })).linkCodeHash, null);
});

test("⚠️ codes devinés en rafale : trois essais au plus, puis blocage, rien ne part", async () => {
  const { tx, token, code } = await waiting();
  const guesses = Array.from({ length: 12 }, (_, i) => String(i).padStart(6, "0")).filter((c) => c !== code);
  for (let round = 0; round < 4; round += 1) {
    await Promise.allSettled(guesses.map((guess) => service.claim({ token, code: guess, answer: "bleu" })));
  }
  const claim = await Claim.findOne({ transaction: tx._id }).lean();
  assert.equal(claim.status, "locked");
  assert.equal(claim.failedAttempts, 3);
  await assert.rejects(service.claim({ token, code, answer: "bleu" }), (err) => err.code === "CLAIM_LOCKED");
  assert.equal(payouts.includes(String(tx._id)), false);
});
