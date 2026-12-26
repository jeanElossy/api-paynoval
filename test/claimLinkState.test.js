"use strict";

/**
 * L'EXPÉDITEUR SAIT SI LE LIEN EST PARTI (2026-12-26). Un SMS échoué laissait
 * un transfert « en attente » sans que personne ne soit prévenu. Le vrai
 * service et le vrai contrôleur tournent ; base et SMS sont remplacés.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

function stub(id, exports) {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const TX = "6b062e76e0b4d4442014389a";
const SENDER = "6b062e76e0b4d44420143800";
const RECEIVER = "6b062e76e0b4d44420143811";
const ago = (ms) => new Date(Date.now() - ms);

let claim;
let sms;
let readFails = false;

const Claims = {
  findOne: (filter) => ({
    lean: async () => {
      if (readFails) throw new Error("base muette");
      return String(filter.transaction) === TX && String(filter.sender) === SENDER ? { ...claim } : null;
    },
  }),
  updateOne: async (_filter, { $set }) => {
    Object.assign(claim, $set);
    return { modifiedCount: 1 };
  },
};
const txDoc = () => {
  const data = { _id: TX, sender: SENDER, receiver: RECEIVER, mode: "live", status: "pending", providerStatus: "AWAITING_RECIPIENT_CLAIM", amountTarget: "5000", currencyTarget: "XOF" };
  return { ...data, toJSON: () => ({ id: TX, sender: SENDER, receiver: RECEIVER, status: data.status }) };
};

stub("../src/models/TransferClaim", () => Claims);
stub("../src/services/transferClaims/claimSms", { sendClaimLink: async () => sms(), claimLinkBase: () => "x", buildClaimLink: () => "x", sendClaimCode: async () => ({}) });
const real = require("../src/services/transactions/shared/runtime");
stub("../src/services/transactions/shared/runtime", Object.create(real, {
  txConn: { value: {} },
  Transaction: { value: { findById: async () => txDoc() } },
}));
stub("../src/services/transactions/shared/helpers", { ...require("../src/services/transactions/shared/helpers"), pickAuthedUserId: (req) => req.userId });
stub("../src/services/monerails/monerailsSync", { refreshWatchedOrder: () => {} });

const service = require("../src/services/transferClaims/claimService");
const { getTransactionController } = require("../src/services/transactions/handlers/getTransaction");

const send = () => service.sendLinkAfterCommit({ tx: txDoc(), token: "t".repeat(43), recipientPhoneE164: "+2250100000000", senderName: "Awa" });
async function readAs(userId) {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await getTransactionController({ params: { id: TX }, userId }, res, (err) => { throw err; });
  return res.body.data;
}

test.beforeEach(() => {
  readFails = false;
  claim = { mode: "live", status: "open", createdAt: new Date(), recipientPhoneLast4: "0000", linkResendCount: 0, linkSmsSentAt: null, linkSmsFailedAt: null };
});

test("SMS refusé : l'expéditeur le voit tout de suite, avec 4 chiffres seulement", async () => {
  sms = () => { throw Object.assign(new Error("x"), { code: "TWILIO_21408" }); };
  assert.equal((await send()).sent, false);
  const data = await readAs(SENDER);
  assert.deepEqual(data.claimLink, { sent: false, phoneLast4: "0000", resendsLeft: 3 });
  assert.ok(!JSON.stringify(data).includes("0100000000"));
});

test("un renvoi raté efface l'ancien « envoyé » : son lien vient d'être remplacé", async () => {
  sms = () => ({ sent: true });
  await send();
  assert.equal((await readAs(SENDER)).claimLink.sent, true);
  sms = () => { throw Object.assign(new Error("x"), { code: "CLAIM_SMS_TIMEOUT" }); };
  await send();
  assert.equal((await readAs(SENDER)).claimLink.sent, false);
  sms = () => ({ sent: true });
  await send();
  assert.equal((await readAs(SENDER)).claimLink.sent, true, "un renvoi réussi lève l'alerte");
});

test("envoi en cours : rien d'affirmé ; sans trace après une minute : non parti", async () => {
  assert.equal((await readAs(SENDER)).claimLink.sent, null);
  claim.createdAt = ago(61_000);
  assert.equal((await readAs(SENDER)).claimLink.sent, false);
});

test("jamais au destinataire, ni en simulation, ni une fois réclamé ; une base muette ne casse pas la lecture", async () => {
  assert.equal("claimLink" in (await readAs(RECEIVER)), false);
  claim.status = "claimed";
  assert.equal("claimLink" in (await readAs(SENDER)), false);
  claim = { ...claim, status: "open", mode: "sandbox" };
  assert.equal("claimLink" in (await readAs(SENDER)), false);
  readFails = true;
  assert.equal((await readAs(SENDER)).status, "pending");
});
