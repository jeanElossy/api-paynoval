"use strict";

/**
 * UN MESSAGE NOMME LA PERSONNE OU L'OPÉRATEUR, JAMAIS « DESTINATAIRE »
 * (signalé par l'utilisateur, 2026-12-26 : push, app et e-mail).
 *
 * Constaté : un événement adressé à l'expéditeur SEUL (transfert bloqué, en
 * vérification, annulé pendant la vérification) ne chargeait pas le compte du
 * bénéficiaire et écrivait « vers Destinataire ». Dix opérateurs sur quatorze
 * s'affichaient « Mobile Money ». Et l'on annonçait « a reçu un lien par SMS »
 * avant même d'avoir tenté l'envoi. Ce test échoue si l'un d'eux revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { buildMessages, buildNotificationData } = require("../src/services/transactions/transactionNotificationService");
const copy = require("../src/services/transactions/operationNotificationCopy");
const { MOBILE_MONEY_OPERATOR_CATALOG } = require("../src/providers/monerails/monerailsRules");

const VAGUE = /destinataire|expéditeur|bénéficiaire externe|source externe/i;
const STATUSES = ["initiated", "confirmed", "refunded", "cancelled", "review_approved", "claim_locked", "claim_rejected", "locked"];

const ctx = (extra = {}) => ({
  senderName: "Awa Koné",
  receiverName: "Koffi Yao",
  senderAmount: 10000,
  receiverAmount: 10000,
  senderCurrency: "XOF",
  receiverCurrency: "XOF",
  reference: "PNV-42",
  ...extra,
});

const textsOf = (messages) => [messages.sender, messages.receiver].filter(Boolean).flatMap((m) => [m.title, m.message]);

for (const status of STATUSES) {
  test(`« ${status} » : le nom de la personne, jamais un mot vague`, () => {
    const named = buildMessages(status, ctx());
    assert.match(named.sender.message, /Koffi Yao/);
    if (named.receiver) assert.match(named.receiver.message, /Awa Koné/);
    for (const text of textsOf(named)) assert.doesNotMatch(text, VAGUE);
  });

  test(`« ${status} » sans nom : la phrase reste correcte`, () => {
    for (const text of textsOf(buildMessages(status, ctx({ senderName: "", receiverName: "" })))) {
      assert.doesNotMatch(text, VAGUE);
      assert.doesNotMatch(text, /undefined|null| {2}|(vers|de) (a|est)\b|\bde vous\b|\b(vers|de)\./);
    }
  });
}

test("expéditeur seul prévenu : le nom vient de la transaction, le compte n'étant pas chargé", () => {
  const data = buildNotificationData(
    { _id: "t1", reference: "PNV-42", nameDestinataire: "Koffi Yao" }, "locked", 10, "XOF", { _id: "s", fullName: "Awa Koné" }, {}, { role: "sender" }
  );
  assert.equal(data.receiverName, "Koffi Yao");
  assert.equal(data.senderName, "Awa Koné");
});

test("mots de remplissage et adresses e-mail ne sont pas des noms", () => {
  for (const value of ["Destinataire", " source  externe ", "Bénéficiaire externe", "EXPÉDITEUR", "koffi@exemple.ci", "", null, undefined]) {
    assert.equal(copy.realNameOf(value), "", String(value));
  }
  assert.equal(copy.realNameOf("Destinataire", "Koffi  Yao"), "Koffi Yao");
});

test("les quatorze opérateurs servis portent leur nom commercial", () => {
  for (const [key, { name }] of Object.entries(MOBILE_MONEY_OPERATOR_CATALOG)) {
    assert.equal(copy.operatorNameOf(key), name, key);
    assert.equal(copy.operatorNameOf(key.toUpperCase()), name, key);
  }
  assert.equal(copy.operatorNameOf("orange_money_ci"), "Orange Money");
  assert.equal(copy.operatorNameOf("inconnu"), null);
  assert.equal(copy.operatorNameOf("constructor"), null);
});

test("lien SMS : annoncé au futur, car la notification part avant le SMS", () => {
  const build = (recipientName) =>
    copy.buildHolderMessage({ operation: "TRANSFER", status: "initiated", beneficiary: "Koffi Yao · Wave", recipientName, awaitingClaim: true }).message;

  assert.match(build("Koffi Yao"), /Koffi Yao va recevoir un lien par SMS/);
  for (const text of [build("Koffi Yao"), build("")]) {
    assert.doesNotMatch(text, VAGUE);
    assert.doesNotMatch(text, /a reçu un lien/);
  }
});
