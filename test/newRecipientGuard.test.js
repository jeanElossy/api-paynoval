"use strict";

/**
 * Garde-fou « nouveau numéro » (`newRecipientGuard.js`, décision du
 * 2026-12-15) : premier envoi vers un numéro jamais payé avec succès ⇒
 * plafond (100 000 F CFA / 200 $ CA) + confirmation de l'expéditeur.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  FIRST_TRANSFER_CAPS,
  assessFirstTransfer,
  isFirstTransferToRecipient,
} = require("../src/services/payoutRecipients/newRecipientGuard");
const errorHandler = require("../src/middleware/errorHandler");

test("plafonds décidés : 100 000 F CFA et 200 $ CA", () => {
  assert.deepEqual(FIRST_TRANSFER_CAPS, { XOF: 100000, XAF: 100000, CAD: 200 });
});

test("numéro déjà payé : aucune contrainte", () => {
  assert.deepEqual(
    assessFirstTransfer({ isFirstTransfer: false, amount: 5_000_000, currency: "XOF", acknowledged: false }),
    { firstTransfer: false }
  );
});

test("premier envoi : au-delà du plafond ⇒ 403 avec le plafond ; en deçà sans confirmation ⇒ 428", () => {
  assert.throws(
    () => assessFirstTransfer({ isFirstTransfer: true, amount: 100001, currency: "xof", acknowledged: true }),
    (err) => err.status === 403 && err.code === "NEW_RECIPIENT_LIMIT" && err.limit === 100000 && err.limitCurrency === "XOF"
  );
  assert.throws(
    () => assessFirstTransfer({ isFirstTransfer: true, amount: 200.01, currency: "CAD", acknowledged: true }),
    { code: "NEW_RECIPIENT_LIMIT" }
  );
  assert.throws(
    () => assessFirstTransfer({ isFirstTransfer: true, amount: 50000, currency: "XOF", acknowledged: "true" }),
    (err) => err.status === 428 && err.code === "NEW_RECIPIENT_CONFIRMATION_REQUIRED"
  );
  assert.deepEqual(
    assessFirstTransfer({ isFirstTransfer: true, amount: 100000, currency: "XOF", acknowledged: true }),
    { firstTransfer: true, limit: 100000, currency: "XOF" }
  );
});

test("devise sans plafond décidé, montant illisible : REFUS, jamais « pas de plafond »", () => {
  assert.throws(
    () => assessFirstTransfer({ isFirstTransfer: true, amount: 10, currency: "EUR", acknowledged: true }),
    { code: "NEW_RECIPIENT_CURRENCY_UNSUPPORTED" }
  );
  assert.throws(
    () => assessFirstTransfer({ isFirstTransfer: true, amount: null, currency: "XOF", acknowledged: true }),
    { code: "NEW_RECIPIENT_AMOUNT_INVALID" }
  );
});

test("déjà payé = réclamation de CE compte, CE numéro, CE monde, transaction confirmée", async () => {
  const seen = [];
  const deps = (ids, confirmed) => ({
    findClaimTransactionIds: async (q) => {
      seen.push(q);
      return ids;
    },
    anyConfirmed: async (list) => confirmed && list.length > 0,
  });

  assert.equal(await isFirstTransferToRecipient({ senderId: "u1", mode: "live", phoneE164: "+2250700000001" }, deps([], false)), true);
  assert.equal(await isFirstTransferToRecipient({ senderId: "u1", mode: "live", phoneE164: "+2250700000001" }, deps(["t1"], false)), true, "envoi non abouti : toujours nouveau");
  assert.equal(await isFirstTransferToRecipient({ senderId: "u1", mode: "live", phoneE164: "+2250700000001" }, deps(["t1"], true)), false);
  assert.deepEqual(seen[0], { senderId: "u1", mode: "live", phoneE164: "+2250700000001" });
  assert.equal(await isFirstTransferToRecipient({ senderId: "u1", mode: null, phoneE164: "+225" }, deps(["t1"], true)), true, "donnée absente : jamais présumé connu");
});

test("réponse d'erreur : le plafond et sa devise sont relayés, rien d'autre", () => {
  let body = null;
  const res = { status() { return this; }, json(b) { body = b; return this; } };
  let err;
  try {
    assessFirstTransfer({ isFirstTransfer: true, amount: 300, currency: "CAD", acknowledged: true });
  } catch (e) {
    err = e;
  }
  errorHandler(err, { originalUrl: "/x", method: "POST" }, res, () => {});
  assert.equal(body.code, "NEW_RECIPIENT_LIMIT");
  assert.equal(body.limit, 200);
  assert.equal(body.currency, "CAD");
});

test("câblage : après le prix, AVANT la réservation ; transfert mobile money vers un tiers seulement", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "../src/services/transactions/handlers/initiateExternalTransactions.js"),
    "utf8"
  );
  const outbound = src.slice(src.indexOf("async function initiateOutboundExternal("));
  const pricing = outbound.indexOf("const pricingCtx = await buildPricingContext(");
  const guard = outbound.indexOf("assessFirstTransfer({");
  const reserve = outbound.indexOf("await reserveSenderFunds(");
  assert.ok(pricing > 0 && guard > pricing && reserve > guard);
  assert.match(outbound, /if \(claimPhoneE164 && flow === OUTBOUND_EXTERNAL_FLOWS\.PAYNOVAL_TO_MOBILEMONEY_PAYOUT\) \{/);
  assert.match(outbound, /acknowledged: body\.newRecipientAcknowledged === true,/);
});
