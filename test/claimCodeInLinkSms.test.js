"use strict";

/**
 * UN SEUL SMS : LE LIEN ET SON CODE (décision de l'utilisateur, 2026-12-27).
 * Le code arrivait dans un second SMS, à demander depuis la page ; il
 * n'arrivait pas et le transfert restait bloqué. Le vrai service tourne ; la
 * base, le SMS et le versement sont remplacés.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const TX = "6b062e76e0b4d4442014389a";
const SENDER = "6b062e76e0b4d44420143800";
const DAY = 24 * 60 * 60 * 1000;

let claim;
let tx;
let smsSent;
let backendConfirms;
let payouts;

const same = (a, b) => String(a) === String(b);
/** Filtre Mongo réduit à ce que le service emploie : égalité, `$in`, `$ne`. */
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, want]) => {
    const have = doc[key] ?? null;
    if (want && typeof want === "object" && "$in" in want) return want.$in.some((w) => same(w, have));
    if (want && typeof want === "object" && "$ne" in want) return !same(want.$ne, have);
    return same(want, have);
  });
const collection = (get) => ({
  findOne(filter) {
    const out = { select: () => out, lean: async () => (matches(get(), filter) ? { ...get() } : null) };
    return out;
  },
  findById(id) {
    return this.findOne({ _id: id });
  },
  async updateOne(filter, { $set = {}, $inc = {} }) {
    const doc = get();
    if (!matches(doc, filter)) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(doc, $set);
    for (const [key, by] of Object.entries($inc)) doc[key] = Number(doc[key] || 0) + by;
    return { matchedCount: 1, modifiedCount: 1 };
  },
});

stub("../src/models/TransferClaim", () => collection(() => claim));
stub("../src/services/transferClaims/claimSms", {
  claimLinkBase: () => "https://paynoval.com/r",
  buildClaimLink: (token) => `https://paynoval.com/r/${token}`,
  sendClaimLink: async (message) => {
    if (message.mode === "sandbox") return { sent: false, reason: "SANDBOX" };
    smsSent.push({ kind: "link", ...message });
    return { sent: true, ...(backendConfirms ? { codeIncluded: true } : {}) };
  },
  sendClaimCode: async (message) => {
    smsSent.push({ kind: "code", ...message });
    return { sent: true };
  },
});
const real = require("../src/services/transactions/shared/runtime");
stub("../src/services/transactions/shared/runtime", Object.create(real, {
  txConn: { value: {} },
  Transaction: { value: collection(() => tx) },
}));
stub("../src/services/transactions/handlers/submitExternalExecution", {
  submitExternalExecution: async ({ transactionId }) => {
    payouts.push(transactionId);
    return { status: "processing" };
  },
});
stub("../src/services/transactions/handlers/cancelTransaction", { cancelWithoutFee: async () => ({}) });
stub("../src/services/transactions/transactionNotificationService", { notifyTransactionEvent: async () => {} });

const rules = require("../src/services/transferClaims/claimRules");
const service = require("../src/services/transferClaims/claimService");
const { hashSecurityAnswer } = require("../src/services/transactions/shared/helpers");

/** Envoie le lien comme l'initiation et rend ce que le destinataire a reçu. */
async function sendLink() {
  const token = rules.newClaimToken();
  claim.tokenHash = rules.hashClaimToken(token);
  await service.sendLinkAfterCommit({ tx, token, recipientPhoneE164: claim.recipientPhoneE164, senderName: "Awa Koné" });
  return { token, code: smsSent.at(-1)?.code };
}
/** Un code bien formé qui n'est aucun de ceux donnés. */
const wrongCode = (...codes) => ["111111", "222222", "333333"].find((c) => !codes.includes(c));
const refusedWith = (code) => (err) => err.code === code;

test.beforeEach(() => {
  smsSent = [];
  payouts = [];
  backendConfirms = true;
  tx = {
    _id: TX, sender: SENDER, senderName: "Awa Koné", mode: "live", flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", status: "pending",
    providerStatus: "AWAITING_RECIPIENT_CLAIM", fundsReserved: true, reserveReleased: false, amountTarget: "10000",
    currencyTarget: "XOF", securityQuestion: "Couleur ?", securityAnswerHash: hashSecurityAnswer("bleu"),
  };
  claim = {
    _id: new mongoose.Types.ObjectId(), transaction: TX, sender: SENDER, mode: "live", status: "open", failedAttempts: 0,
    expiresAt: new Date(Date.now() + 7 * DAY), recipientPhoneE164: "+2250700000001", recipientPhoneLast4: "0001",
    otpSendCount: 0, linkResendCount: 0, identityCheck: { required: false, status: "not_required" },
  };
});

test("le code du SMS et la réponse suffisent : aucun second SMS, et l'argent part une fois", async () => {
  const { token, code } = await sendLink();
  assert.match(code, /^\d{6}$/);
  assert.equal(claim.linkCodeHash.includes(code), false, "jamais le code en clair en base");
  assert.equal((await service.inspect(token)).codeInLinkSms, true, "la page n'a plus à envoyer de code");

  assert.equal((await service.claim({ token, code, answer: "bleu" })).claimed, true);
  assert.deepEqual(smsSent.map((m) => m.kind), ["link"]);
  assert.deepEqual(payouts, [TX]);
  assert.equal(claim.linkCodeHash, null, "le code est mort avec le lien");
  await assert.rejects(service.claim({ token, code, answer: "bleu" }), refusedWith("CLAIM_ALREADY_USED"));
  assert.equal(payouts.length, 1);
});

test("le code vit aussi longtemps que le lien, pas dix minutes ; jamais au-delà", async () => {
  const { token, code } = await sendLink();
  await assert.rejects(service.claim({ token, code, answer: "bleu", now: Date.now() + 8 * DAY }), refusedWith("CLAIM_EXPIRED"));
  assert.equal((await service.claim({ token, code, answer: "bleu", now: Date.now() + 6 * DAY })).claimed, true);
});

test("⚠️ il faut toujours les DEUX : code faux ou réponse fausse, trois essais, puis blocage", async () => {
  const { token, code } = await sendLink();
  await assert.rejects(service.claim({ token, code, answer: "rouge" }), refusedWith("CLAIM_PROOF_INVALID"));
  await assert.rejects(service.claim({ token, code: wrongCode(code), answer: "bleu" }), refusedWith("CLAIM_PROOF_INVALID"));
  await assert.rejects(service.claim({ token, code: "", answer: "bleu" }), refusedWith("CLAIM_LOCKED"));
  await assert.rejects(service.claim({ token, code, answer: "bleu" }), refusedWith("CLAIM_LOCKED"));
  assert.deepEqual(payouts, []);
});

test("renvoi du lien : l'ancien lien ET l'ancien code ne valent plus rien", async () => {
  const old = await sendLink();
  await service.resendClaimLink({ transactionId: TX, senderId: SENDER });
  const { token, code } = smsSent.at(-1);
  assert.notEqual(token, old.token);
  await assert.rejects(service.claim({ token: old.token, code: old.code, answer: "bleu" }), refusedWith("CLAIM_NOT_FOUND"));
  if (old.code !== code) {
    await assert.rejects(service.claim({ token, code: old.code, answer: "bleu" }), refusedWith("CLAIM_PROOF_INVALID"));
  }
  assert.equal((await service.claim({ token, code, answer: "bleu" })).claimed, true);
});

test("renvoi par l'équipe : même numéro, compteur à part, lien bloqué jamais rouvert", async () => {
  const AGENT = "6b062e76e0b4d44420143811";
  const old = await sendLink();
  claim.linkResendCount = 3;
  const t0 = Date.now();

  const out = await service.resendClaimLinkAsStaff({ transactionId: TX, staffId: AGENT, now: t0 });
  assert.deepEqual(out, { sent: true, phoneLast4: "0001", resendsLeft: 2 });
  assert.equal(smsSent.at(-1).phoneE164, "+2250700000001");
  assert.notEqual(smsSent.at(-1).token, old.token);
  assert.equal(claim.linkResendCount, 3, "les essais de l'expéditeur ne bougent pas");
  assert.equal(String(claim.staffLastResentBy), AGENT);

  const again = (at) => service.resendClaimLinkAsStaff({ transactionId: TX, staffId: AGENT, now: t0 + at });
  await assert.rejects(again(1000), refusedWith("LINK_RESEND_COOLDOWN"));
  await again(61_000);
  await again(122_000);
  await assert.rejects(again(200_000), refusedWith("LINK_RESEND_LIMIT"));

  claim.staffResendCount = 0;
  claim.status = "locked";
  await assert.rejects(again(300_000), refusedWith("CLAIM_LOCKED"));
  await assert.rejects(service.resendClaimLinkAsStaff({ transactionId: TX, staffId: "" }), refusedWith("CLAIM_NOT_FOUND"));
});

test("deux renvois simultanés, un client et un agent : un seul SMS part", async () => {
  await sendLink();
  smsSent = [];
  const results = await Promise.allSettled([
    service.resendClaimLink({ transactionId: TX, senderId: SENDER }),
    service.resendClaimLinkAsStaff({ transactionId: TX, staffId: SENDER }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(smsSent.length, 1);
});

test("secours : un code demandé depuis la page n'invalide pas celui du SMS, et expire en dix minutes", async () => {
  const { token, code } = await sendLink();
  await service.requestCode(token);
  const extra = smsSent.at(-1);
  assert.equal(extra.kind, "code");
  if (extra.code !== code) {
    await assert.rejects(
      service.claim({ token, code: extra.code, answer: "bleu", now: Date.now() + 11 * 60 * 1000 }),
      refusedWith("CLAIM_PROOF_INVALID")
    );
  }
  assert.equal((await service.claim({ token, code, answer: "bleu" })).claimed, true);
});

test("backend pas encore à jour : le SMS part sans code, la page garde « Envoyer le code »", async () => {
  backendConfirms = false;
  const { token } = await sendLink();
  assert.equal((await service.inspect(token)).codeInLinkSms, false);
  assert.ok(claim.linkSmsSentAt);
});

test("lien envoyé avant cette version : rien n'est deviné, le code se demande comme avant", async () => {
  const token = rules.newClaimToken();
  claim.tokenHash = rules.hashClaimToken(token);
  assert.equal((await service.inspect(token)).codeInLinkSms, false);
  await assert.rejects(service.claim({ token, code: "123456", answer: "bleu" }), refusedWith("OTP_REQUIRED"));
  await service.requestCode(token);
  assert.equal((await service.claim({ token, code: smsSent.at(-1).code, answer: "bleu" })).claimed, true);
});

test("identité exigée : rien ne part, et le même code resert si la vérification est reprise plus tard", async () => {
  claim.identityCheck = { required: true, status: "required" };
  const { token, code } = await sendLink();
  assert.deepEqual(await service.claim({ token, code, answer: "bleu" }), { claimed: false, identityRequired: true, identityStatus: "required" });
  assert.deepEqual(payouts, []);
  await assert.rejects(service.startIdentity({ token, now: Date.now() + 31 * 60 * 1000 }), refusedWith("IDENTITY_PROOFS_REQUIRED"));
  assert.equal((await service.claim({ token, code, answer: "bleu" })).identityRequired, true);
  assert.deepEqual(smsSent.map((m) => m.kind), ["link"], "aucun second SMS");
});

test("refus : le code du SMS suffit ; un code faux ne refuse rien", async () => {
  const { token, code } = await sendLink();
  await assert.rejects(service.refuse({ token, code: wrongCode(code) }), refusedWith("CLAIM_PROOF_INVALID"));
  assert.deepEqual(await service.refuse({ token, code }), { refused: true });
  assert.equal(claim.status, "refused");
  assert.equal(claim.linkCodeHash, null);
});

test("simulation : aucun SMS, aucun code tiré ici, la page affiche le sien", async () => {
  claim.mode = tx.mode = "sandbox";
  const { token } = await sendLink();
  assert.deepEqual(smsSent, []);
  assert.equal(claim.linkCodeHash, undefined);
  assert.equal((await service.inspect(token)).codeInLinkSms, false);
  assert.match((await service.requestCode(token)).sandboxCode, /^\d{6}$/);
});

test("transfert fermé entre-temps : aucun SMS ne part avec un code que personne n'acceptera", async () => {
  claim.status = "locked";
  await sendLink();
  assert.deepEqual(smsSent, []);
  assert.ok(claim.linkSmsFailedAt);
});
