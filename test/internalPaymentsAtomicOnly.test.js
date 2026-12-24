"use strict";

/**
 * LE PAIEMENT INTERNE GÉNÉRIQUE RESTE RETIRÉ
 * ============================================================================
 *
 * Faille P1 (2026-12-24) : `POST /api/v1/internal-payments` créditait un
 * portefeuille sur la foi d'un `kind` reçu. Le backend y relayait un `kind`
 * choisi par le client : 0 → 4 000 000 XOF en 4 appels, au labo.
 *
 * Ce fichier portait la règle « pas de mouvement sans transaction atomique ».
 * Le mouvement n'existe plus : la règle devient « pas de mouvement du tout ».
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { refuseInternalPayment } = require("../src/controllers/internalPaymentsController");

const SRC = path.join(__dirname, "..", "src");
const lire = (...p) =>
  fs
    .readFileSync(path.join(SRC, ...p), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

function appeler(body) {
  const res = {
    code: null,
    corps: null,
    status(c) {
      this.code = c;
      return this;
    },
    json(b) {
      this.corps = b;
      return this;
    },
  };
  refuseInternalPayment({ body, headers: {} }, res);
  return res;
}

for (const kind of [
  "bonus",
  "cashback",
  "adjustment_credit",
  "cagnotte_withdrawal",
  "adjustment_debit",
  "purchase",
  "cagnotte_participation",
  "generic",
  undefined,
]) {
  test(`kind « ${kind} » : refusé en 410, sans transaction`, () => {
    const res = appeler({
      kind,
      amount: 1_000_000,
      currencySymbol: "XOF",
      toUserId: "64b000000000000000000001",
    });

    assert.equal(res.code, 410);
    assert.equal(res.corps.success, false);
    assert.equal(res.corps.code, "INTERNAL_PAYMENTS_RETIRED");
    assert.equal(res.corps.transactionId, undefined);
  });
}

test("le contrôleur ne sait plus toucher un portefeuille ni une transaction", () => {
  const code = lire("controllers", "internalPaymentsController.js");

  assert.doesNotMatch(code, /TxWalletBalance|models\/Transaction|ledgerService|config\/db/);
});

test("la route n'accepte que le jeton du backend principal", () => {
  const code = lire("routes", "internalPaymentsRoutes.js");

  assert.match(code, /requireInternalAuth\("principal"\)/);
  assert.doesNotMatch(code, /requireInternalAuth\((?:'any'|"any")?\)/);
  assert.match(code, /router\.post\("\/", refuseInternalPayment\)/);
});
