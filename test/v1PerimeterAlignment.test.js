"use strict";

/**
 * Périmètre V1 aligné (2026-12-13) : contrôle de service et numéros ivoiriens.
 *
 * Constaté : la politique du contrôle de service (copie commune backend /
 * Tx-Core, lue par l'app) listait huit pays hors V1 ; Tx-Core acceptait un
 * numéro ivoirien de 8 ou 9 chiffres, que le backend et l'app refusent
 * (dix chiffres depuis 2021). Ce test échoue si l'un revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const policy = require("../src/services/serviceControl/policy");
const { toE164 } = require("../src/utils/phone");

test("contrôle de service : Canada et Côte d'Ivoire seulement", () => {
  assert.deepEqual([...policy.COUNTRIES], ["CA", "CI"]);
});

test("numéro ivoirien : dix chiffres exigés, plus 8 ni 9", () => {
  assert.equal(toE164("0700495952", "CI").e164, "+2250700495952");
  assert.equal(toE164("+225 07 00 49 59 52", "CI").e164, "+2250700495952");
  for (const old of ["00495952", "700495952", "+22500495952", "+225700495952"]) {
    assert.equal(toE164(old, "CI").e164 || null, null, old);
  }
});

test("le numéro du lien d'un transfert mobile money passe par la table des pays (format international compris)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs
    .readFileSync(path.join(__dirname, "../src/services/transactions/handlers/initiateExternalTransactions.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.match(
    src,
    /claimPhoneE164 = isCardPayout\s*\? normalizeE164\(rawPhone\) \|\| toE164\(rawPhone, iso\)\.e164 \|\| null\s*: toE164\(rawPhone, iso\)\.e164 \|\| null;/
  );
});

test("indicatif hors table (+1, +33) : seul le contrôle de longueur s'applique, inchangé", () => {
  assert.equal(toE164("+1 514 555 0199", "").e164, "+15145550199");
  assert.equal(toE164("+33 6 12 34 56 78", "").e164, "+33612345678");
});
