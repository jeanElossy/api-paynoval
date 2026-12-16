"use strict";

/**
 * Nom du destinataire d'un versement mobile money (`payoutRecipientName.js`,
 * 2026-12-15) : jamais le texte de remplissage « Bénéficiaire externe ».
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  resolvePayoutRecipientName,
  isUsableName,
} = require("../src/services/payoutRecipients/payoutRecipientName");

const SRC = path.join(__dirname, "../src");
const user = { fullName: "  Jean   Kouassi " };

test("transfert à un tiers : le nom saisi est EXIGÉ, nettoyé", () => {
  assert.equal(
    resolvePayoutRecipientName({ operationType: "TRANSFER", body: { recipientName: " Awa\tKoné " }, senderUser: user }),
    "Awa Koné"
  );
  assert.equal(
    resolvePayoutRecipientName({ operationType: "TRANSFER", body: { recipientInfo: { name: "Moussa Diop" } }, senderUser: user }),
    "Moussa Diop"
  );

  for (const body of [{}, { recipientName: "A" }, { recipientName: "1234" }, { recipientName: "Bénéficiaire externe" }, { recipientName: "x".repeat(81) }]) {
    assert.throws(
      () => resolvePayoutRecipientName({ operationType: "TRANSFER", body, senderUser: user }),
      (err) => err.status === 400 && err.code === "RECIPIENT_NAME_REQUIRED",
      JSON.stringify(body)
    );
  }
});

test("retrait vers soi : le nom du titulaire du compte, jamais celui du corps de requête", () => {
  assert.equal(
    resolvePayoutRecipientName({ operationType: "WITHDRAW", body: { recipientName: "Autre Personne" }, senderUser: user }),
    "Jean Kouassi"
  );
  assert.equal(
    resolvePayoutRecipientName({ operationType: "WITHDRAW", body: {}, senderUser: { firstName: "Awa", lastName: "Koné" } }),
    "Awa Koné"
  );
  assert.throws(
    () => resolvePayoutRecipientName({ operationType: "WITHDRAW", body: {}, senderUser: { fullName: "" } }),
    { code: "ACCOUNT_NAME_MISSING" }
  );
});

test("le texte de remplissage n'est jamais un nom utilisable", () => {
  assert.equal(isUsableName("Bénéficiaire externe"), false);
  assert.equal(isUsableName("beneficiaire EXTERNE"), false);
  assert.equal(isUsableName("Awa K."), true);
});

test("câblage : nom résolu AVANT la réservation ; l'exécuteur écarte le texte de remplissage", () => {
  const src = fs.readFileSync(path.join(SRC, "services/transactions/handlers/initiateExternalTransactions.js"), "utf8");
  const outbound = src.slice(src.indexOf("async function initiateOutboundExternal("));
  const resolved = outbound.indexOf("resolvePayoutRecipientName({ operationType, body, senderUser })");
  const reserve = outbound.indexOf("await reserveSenderFunds(");
  assert.ok(resolved > 0 && reserve > resolved, "le nom doit être contrôlé avant toute réservation");
  assert.match(outbound, /nameDestinataire: payoutRecipientName \|\| \(isInteracTransfer \? interacContact\.name : null\) \|\| pickExternalDisplayName\(body\)/);

  const exec = fs.readFileSync(path.join(SRC, "services/transactions/providers/mobilemoneyExecutor.js"), "utf8");
  assert.match(exec, /name: usableRecipientName\(ext\.recipientName\) \|\| usableRecipientName\(tx\.nameDestinataire\) \|\| null/);
});
