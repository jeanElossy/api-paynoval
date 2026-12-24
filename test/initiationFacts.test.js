"use strict";

/**
 * UN FAIT, UNE VALEUR (2026-12-24) — champs leurres à l'initiation.
 *
 * Défauts couverts : l'AML lisait `amountSource`, le moteur `amount` ; l'AML
 * lisait `email`, le moteur `recipientInfo.email` ; le numéro vérifié par SMS
 * n'était pas forcément celui débité.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { settleInitiationFacts, settleInitiation, setPhone } = require("../src/services/transactions/shared/initiationFacts");

const src = (rel) => fs.readFileSync(path.join(__dirname, "../src", rel), "utf8");
const DEPOSIT = { funds: "mobilemoney", destination: "paynoval", txType: "DEPOSIT", country: "cote d'ivoire" };
const PAYOUT = { funds: "paynoval", destination: "mobilemoney", txType: "TRANSFER", country: "CI" };
const INTERNAL = { funds: "paynoval", destination: "paynoval", txType: "TRANSFER" };

const lures = [
  ["montant", { ...INTERNAL, amount: 5000, amountSource: 5 }, "amount"],
  ["montant imbriqué", { ...INTERNAL, amount: 5000, money: { source: { amount: 5 } } }, "amount"],
  ["destinataire", { ...INTERNAL, email: "ami@ex.com", recipientInfo: { email: "autre@ex.com" } }, "recipientEmail"],
  ["destinataire (2)", { ...INTERNAL, toEmail: "ami@ex.com", recipientEmail: "autre@ex.com" }, "recipientEmail"],
  ["numéro du retrait", { ...PAYOUT, phoneNumber: "+2250700000001", toPhone: "+2250700000002" }, "phoneNumber"],
  ["numéro du retrait (recipient)", { ...PAYOUT, phoneNumber: "+2250700000001", recipient: "+2250700000002" }, "phoneNumber"],
  ["payeur du dépôt", { ...DEPOSIT, phoneNumber: "+2250700000001", fromPhone: "+2250700000002" }, "phoneNumber"],
  ["bénéficiaire imbriqué", { ...PAYOUT, phoneNumber: "+2250700000001", beneficiary: { phone: "+2250700000002" } }, "phoneNumber"],
  ["devise", { ...INTERNAL, senderCurrencyCode: "CAD", money: { source: { currency: "XOF" } } }, "sourceCurrency"],
  ["pays", { ...PAYOUT, toCountry: "CI", destinationCountry: "FR" }, "destinationCountry"],
  ["type", { ...PAYOUT, action: "withdraw" }, "operation"],
];

for (const [name, body, fact] of lures) {
  test(`leurre refusé : ${name}`, () => {
    assert.throws(() => settleInitiationFacts(body), (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, "CONTRADICTORY_FIELDS");
      assert.equal(err.details.fact, fact);
      return true;
    });
  });
}

test("deux écritures du même fait ne se contredisent pas", () => {
  const body = settleInitiationFacts({
    ...PAYOUT,
    amount: "1 500,50",
    amountSource: 1500.5,
    toEmail: "Awa@Ex.com",
    recipientInfo: { email: "awa@ex.com", phone: "07 00 00 00 01", numero: "0700000001" },
    phoneNumber: "+2250700000001",
    recipient: "0700000001",
    senderCurrencySymbol: "FCFA",
    currencySource: "XOF",
    toCountry: "cote d'ivoire",
    destinationCountry: "Côte d'Ivoire",
    transactionType: "transfer",
    action: "send",
  });

  assert.equal(body.amount, 1500.5);
  assert.equal(body.amountSource, 1500.5);
  assert.equal(body.toEmail, "awa@ex.com");
  // Chaque nom porte désormais LA valeur : aucune étape ne peut en lire une autre.
  for (const phone of [body.phoneNumber, body.recipient, body.recipientInfo.phone, body.recipientInfo.numero]) {
    assert.equal(phone, "+2250700000001");
  }
  assert.equal(body.senderCurrencySymbol, "XOF");
  assert.equal(body.txType, "TRANSFER");
  assert.equal(body.action, "send");
});

test("les charges réelles de l'application passent sans changement de sens", () => {
  const moveMoney = settleInitiationFacts({
    txType: "WITHDRAW", transactionType: "withdraw", action: "withdraw", funds: "paynoval", destination: "mobilemoney",
    amount: 5000, amountSource: 5000, currency: "XOF", currencySource: "XOF", currencyTarget: "XOF", fromCurrency: "XOF", toCurrency: "XOF",
    country: "cote d'ivoire", destinationCountry: "cote d'ivoire", fromCountry: "cote d'ivoire", toCountry: "cote d'ivoire",
    phoneNumber: "+2250700000001", recipientInfo: { phoneNumber: "+2250700000001", operator: "wave" },
  });
  assert.equal(moveMoney.txType, "WITHDRAW");
  assert.equal(moveMoney.action, "withdraw");

  const internal = settleInitiationFacts({
    ...INTERNAL, transactionType: "transfer", amount: 20, amountSource: 20, toEmail: "awa@ex.com",
    recipientInfo: { email: "awa@ex.com", name: "Awa", phoneMasked: "•••01" }, senderCurrencyCode: "CAD", localCurrencyCode: "XOF",
    fromCountry: "canada", toCountry: "cote d'ivoire", country: "cote d'ivoire",
  });
  assert.equal(internal.phoneNumber, undefined);
  assert.equal(internal.recipientInfo.phoneMasked, "•••01");
});

test("sur un envoi, le numéro de l'expéditeur n'est pas celui du destinataire", () => {
  const body = settleInitiationFacts({ ...PAYOUT, phoneNumber: "+2250700000001", senderPhone: "+14165550100" });
  assert.equal(body.senderPhone, "+14165550100");
});

test("après la vérification SMS, plus aucun nom ne porte un autre numéro", () => {
  const body = { phoneNumber: "0700000001", fromPhone: "0700000001", recipientInfo: { phone: "0700000001" } };
  setPhone(body, "+2250700000001");
  assert.deepEqual([body.phoneNumber, body.fromPhone, body.recipientInfo.phone], Array(3).fill("+2250700000001"));
});

test("le contrôle est posé AVANT la normalisation et l'AML", () => {
  const route = src("routes/transactionsRoutes.js");
  const start = route.indexOf('"/initiate",\n  protect');
  const order = ["idempotency()", "settleInitiation", "normalizeProviderRails", "normalizeInitiateBody", "amlMiddleware", "requireTrustedDepositPhone"];
  const at = order.map((name) => route.indexOf(`  ${name},`, start));
  assert.ok(at.every((i) => i > 0), String(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(src("middleware/requireTrustedDepositPhone.js"), /setPhone\(req\.body, phoneE164\)/);

  let passed;
  settleInitiation({ body: { amount: 1, amountSource: 2 } }, {}, (err) => (passed = err));
  assert.equal(passed.code, "CONTRADICTORY_FIELDS");
});

test("l'AML juge le montant du moteur", () => {
  assert.match(src("middleware/aml.js"), /body\.amount \?\? body\.amountSource \?\?/);
});
