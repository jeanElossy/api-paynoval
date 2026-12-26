"use strict";

/**
 * LE CLIENT SAIT POURQUOI LE RENVOI ÉCHOUE (2026-12-26). Un SMS échoué rendait
 * un 503 sans code : l'app disait « réessayez plus tard ». Il coûtait aussi un
 * des trois renvois, pour une panne de notre côté. Vrai service, vraie réponse
 * d'erreur ; base et SMS remplacés.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const TX = "6b062e76e0b4d4442014389a";
const SENDER = "6b062e76e0b4d44420143800";
let claim;
let failWith;

const Claims = {
  findOne: () => ({ select: () => ({ lean: async () => ({ ...claim }) }) }),
  updateOne: async (filter, { $set = {}, $inc = {} }) => {
    const floor = filter.linkResendCount?.$gt;
    if (floor !== undefined && !(claim.linkResendCount > floor)) return { modifiedCount: 0 };
    Object.assign(claim, $set);
    for (const [key, step] of Object.entries($inc)) claim[key] += step;
    return { modifiedCount: 1 };
  },
};

stub("../src/models/TransferClaim", () => Claims);
stub("../src/services/transferClaims/claimSms", {
  sendClaimLink: async () => { throw Object.assign(new Error("x"), { code: failWith, statusCode: 503 }); },
  claimLinkBase: () => "x", buildClaimLink: () => "x", sendClaimCode: async () => ({}),
});
const real = require("../src/services/transactions/shared/runtime");
stub("../src/services/transactions/shared/runtime", Object.create(real, {
  txConn: { value: {} },
  Transaction: { value: { findById: () => ({ select: () => ({ lean: async () => ({ status: "pending", mode: "live", amountTarget: "5000", currencyTarget: "XOF" }) }) }) } },
}));

const service = require("../src/services/transferClaims/claimService");
const errorHandler = require("../src/middleware/errorHandler");

/** Ce que l'app reçoit vraiment : l'erreur du service, rendue par `errorHandler`. */
async function resend() {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await assert.rejects(service.resendClaimLink({ transactionId: TX, senderId: SENDER }), (err) => {
    errorHandler(err, { originalUrl: "/claim-link-resend", method: "POST" }, res, () => {});
    return true;
  });
  return res.body;
}

test.beforeEach(() => {
  claim = {
    _id: "6b062e76e0b4d44420143822", transaction: TX, sender: SENDER, mode: "live", status: "open", linkResendCount: 0,
    linkLastResentAt: null, recipientPhoneE164: "+2250100000000", recipientPhoneLast4: "0000", expiresAt: new Date(Date.now() + 3_600_000),
  };
});

test("SMS échoué : le code arrive jusqu'à l'app, sans la cause technique", async () => {
  failWith = "TWILIO_SENDER_MISSING";
  const body = await resend();
  assert.equal(body.status, 503);
  assert.equal(body.code, "LINK_SMS_FAILED");
  assert.ok(!JSON.stringify(body).includes("TWILIO"));
});

test("SMS sûrement pas parti : le renvoi est rendu, la minute d'attente reste", async () => {
  failWith = "TWILIO_SENDER_MISSING";
  await resend();
  assert.equal(claim.linkResendCount, 0);
  assert.equal((await resend()).code, "LINK_RESEND_COOLDOWN");
});

test("refus net de notre serveur : aucun SMS, le renvoi est rendu", async () => {
  for (const reason of ["CLAIM_SMS_HTTP_400", "CLAIM_SMS_HTTP_429", "TWILIO_21408"]) {
    failWith = reason;
    claim.linkLastResentAt = null;
    await resend();
    assert.equal(claim.linkResendCount, 0, reason);
  }
});

test("doute (délai dépassé) : le SMS a pu partir, le renvoi reste compté", async () => {
  for (const reason of ["CLAIM_SMS_TIMEOUT", "CLAIM_SMS_UNREACHABLE", "TWILIO_SEND_FAILED", "CLAIM_SMS_HTTP_502", "CLAIM_SMS_HTTP_408", "CLAIM_SMS_HTTP_409"]) {
    failWith = reason;
    claim.linkResendCount = 0;
    claim.linkLastResentAt = null;
    await resend();
    assert.equal(claim.linkResendCount, 1, reason);
  }
});
