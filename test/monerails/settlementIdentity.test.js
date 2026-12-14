"use strict";

/**
 * Identité du règlement (`src/services/settlement/settlementIdentity.js`) et
 * son branchement : un rappel ne règle QUE la transaction qu'il désigne, pour
 * EXACTEMENT le montant de l'ordre envoyé quand le prestataire l'a confirmé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { checkSettlementIdentity } = require("../../src/services/settlement/settlementIdentity");
const { STORED_PAYLOAD_FIELDS } = require("../../src/services/webhooks/webhookEventStore");

const payoutTx = {
  reference: "PNV-OUT001",
  flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  amountSource: 50,
  currencySource: "CAD",
  amountTarget: 25000,
  currencyTarget: "XOF",
};

const depositTx = {
  reference: "PNV-DEP001",
  flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  amountSource: 10000,
  currencySource: "XOF",
  amountTarget: 10000,
  currencyTarget: "XOF",
};

test("versement : montant REÇU par le bénéficiaire, dans sa devise", () => {
  const ok = { reference: "PNV-OUT001", amountVerified: true, amount: 25000, currency: "xof" };
  assert.deepEqual(checkSettlementIdentity(payoutTx, ok), { ok: true });

  // Le montant de l'expéditeur n'est PAS celui de l'ordre envoyé.
  assert.equal(
    checkSettlementIdentity(payoutTx, { ...ok, amount: 50, currency: "CAD" }).code,
    "SETTLEMENT_AMOUNT_MISMATCH"
  );
  assert.equal(checkSettlementIdentity(payoutTx, { ...ok, amount: 24999 }).code, "SETTLEMENT_AMOUNT_MISMATCH");
  assert.equal(checkSettlementIdentity(payoutTx, { ...ok, currency: "XAF" }).code, "SETTLEMENT_CURRENCY_MISMATCH");
});

test("encaissement : montant PRÉLEVÉ chez le payeur", () => {
  const ok = { reference: "PNV-DEP001", amountVerified: true, amount: 10000, currency: "XOF" };
  assert.deepEqual(checkSettlementIdentity(depositTx, ok), { ok: true });
  assert.equal(checkSettlementIdentity(depositTx, { ...ok, amount: 100 }).code, "SETTLEMENT_AMOUNT_MISMATCH");
});

test("montant illisible, ou attendu inconnu : refus, jamais un règlement à l'aveugle", () => {
  const base = { amountVerified: true, amount: 25000, currency: "XOF" };
  assert.equal(checkSettlementIdentity(payoutTx, { ...base, amount: null }).code, "SETTLEMENT_AMOUNT_MISMATCH");
  assert.equal(
    checkSettlementIdentity({ flow: "PAYNOVAL_INTERNAL_TRANSFER" }, base).code,
    "SETTLEMENT_EXPECTED_AMOUNT_UNKNOWN"
  );
  assert.equal(
    checkSettlementIdentity({ flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", currencyTarget: "XOF" }, base).code,
    "SETTLEMENT_EXPECTED_AMOUNT_UNKNOWN"
  );
});

test("Decimal128 : le montant stocké se lit par sa représentation texte", () => {
  const tx = { ...payoutTx, amountTarget: { toString: () => "25000" } };
  assert.deepEqual(
    checkSettlementIdentity(tx, { amountVerified: true, amount: 25000, currency: "XOF" }),
    { ok: true }
  );
});

test("référence : deux références contradictoires ⇒ refus, même sans montant vérifié", () => {
  assert.equal(
    checkSettlementIdentity(payoutTx, { reference: "PNV-AUTRE" }).code,
    "SETTLEMENT_REFERENCE_MISMATCH"
  );
  assert.deepEqual(checkSettlementIdentity(payoutTx, {}), { ok: true });
});

test("sans montant vérifié par l'adaptateur : comportement antérieur (montants de la transaction)", () => {
  assert.deepEqual(checkSettlementIdentity(payoutTx, { amount: 1, currency: "EUR" }), { ok: true });
  // `amountVerified` doit être `true` explicite.
  assert.deepEqual(checkSettlementIdentity(payoutTx, { amountVerified: "true", amount: 1 }), { ok: true });
});

test("rejeu : le drapeau est conservé au registre, le rejeu subit le même contrôle", () => {
  assert.ok(STORED_PAYLOAD_FIELDS.includes("amountVerified"));
  assert.ok(STORED_PAYLOAD_FIELDS.includes("amount"));
  assert.ok(STORED_PAYLOAD_FIELDS.includes("currency"));
});

test("moteur : le contrôle suit la frontière des modes et PRÉCÈDE toute écriture", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "../../src/controllers/externalSettlementController.js"),
    "utf8"
  );
  const body = src.slice(src.indexOf("async function settleExternalTransaction("));

  const modeGate = body.indexOf("if (txMode !== expectedMode)");
  const identity = body.indexOf("checkSettlementIdentity(tx, payload)");
  const firstWrite = body.indexOf("appendWebhookHistory(tx, payload)");

  assert.ok(modeGate > 0 && identity > modeGate, "après la frontière des modes");
  assert.ok(firstWrite > identity, "avant la première écriture sur la transaction");

  // Un écart LÈVE (409, code nommé) : ni retour silencieux, ni simple journal.
  assert.match(
    body,
    /const identity = checkSettlementIdentity\(tx, payload\);\s*\n\s*if \(!identity\.ok\) \{[\s\S]{0,400}?throw createError\(409, [^)]*\{\s*code: identity\.code,/
  );
});

test("rappel : la charge de règlement porte `amountVerified` en booléen strict", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "../../src/controllers/providerWebhookController.js"),
    "utf8"
  );
  assert.match(src, /amountVerified: parsed\?\.amountVerified === true,/);
  assert.match(src, /amountVerified: charge\.amountVerified === true,/);
});
