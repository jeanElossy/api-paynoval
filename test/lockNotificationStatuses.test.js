"use strict";

/**
 * Blocages après trop d'essais faux : statuts DÉCLARÉS, expéditeur seul,
 * message utile (2026-12-13).
 *
 * Constaté : `locked` (transfert interne) et `claim_locked` (lien de
 * réclamation) n'étaient pas dans `STATUS_TYPES` — chaque émission
 * journalisait « statut non déclaré » ; et `locked` partait aux DEUX parties
 * avec le texte générique « … a changé de statut: locked ». Ce test échoue si
 * l'un revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { resolveTransactionType } = require("../src/services/notifications/transactionTypes");
const { buildMessages, SENDER_ONLY_EVENTS } = require("../src/services/transactions/transactionNotificationService");

const CTX = {
  senderName: "Awa",
  receiverName: "Koffi",
  senderAmount: 10000,
  receiverAmount: 10000,
  senderCurrency: "XOF",
  receiverCurrency: "XOF",
  reference: "PNV-42",
};

test("locked et claim_locked sont déclarés : type du transfert envoyé, sans repli", () => {
  for (const status of ["locked", "claim_locked"]) {
    assert.deepEqual(resolveTransactionType({ status, role: "sender" }), { type: "TRANSACTION_SENT", matched: true }, status);
    assert.equal(resolveTransactionType({ status, role: "receiver" }).matched, true, status);
  }
});

test("locked : l'expéditeur seul, avec ce qu'il peut faire ; jamais le statut technique", () => {
  const m = buildMessages("locked", CTX);
  assert.equal(m.receiver, null);
  assert.equal(m.sender.title, "Transfert bloqué");
  assert.match(m.sender.message, /PNV-42/);
  assert.match(m.sender.message, /fonds restent réservés/);
  assert.match(m.sender.message, /annuler/);
  assert.doesNotMatch(`${m.sender.title} ${m.sender.message}`, /changé de statut|: locked\b/);
  assert.ok(SENDER_ONLY_EVENTS.has("locked"));
  assert.ok(SENDER_ONLY_EVENTS.has("claim_locked"));
});

test("le catalogue des types reste identique à l'octet près dans les deux dépôts", (t) => {
  const here = path.join(__dirname, "../src/services/notifications/transactionTypes.js");
  const there = path.join(__dirname, "../../paynoval-backend/services/notifications/transactionTypes.js");
  if (!fs.existsSync(there)) return t.skip("dépôt voisin absent (copie isolée)");
  assert.equal(fs.readFileSync(here, "utf8"), fs.readFileSync(there, "utf8"));
});
