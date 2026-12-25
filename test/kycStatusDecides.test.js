"use strict";

/**
 * Le STATUT d'identité décide, pas le niveau acquis avant (2026-12-25). Un client rejeté,
 * ou gelé pour sanctions par Sumsub, gardait `kycLevel: 2` : l'argent passait encore.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { buildEligibilityFailures, isKycVerified } = require("../src/services/transactions/shared/transactionEligibility");

for (const kycStatus of ["rejected", "pending", "on_hold", "unverified"]) {
  test(`« ${kycStatus} » n'est pas vérifié, même avec un ancien niveau 2`, () => {
    assert.equal(isKycVerified({ kycStatus, kycLevel: 2, kycVerified: true }), false);
  });
}

test("« verified » l'est, et un ancien compte sans statut garde son niveau", () => {
  assert.equal(isKycVerified({ kycStatus: "verified", kycLevel: 0 }), true);
  assert.equal(isKycVerified({ kycLevel: 2 }), true);
  assert.equal(isKycVerified({}), false);
});

test("un compte rejeté est refusé avant tout mouvement", () => {
  const user = { _id: "652f1c0a9d3b4e0012ab34cd", emailVerified: true, phoneVerified: true, accountStatus: "active", kycLevel: 2, kycStatus: "rejected" };
  const codes = (u) => buildEligibilityFailures(u).map((f) => f.code).join(" ");
  assert.match(codes(user), /KYC/);
  assert.doesNotMatch(codes({ ...user, kycStatus: "verified" }), /KYC/);
});

test("l'AML n'a pas sa propre lecture du statut", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/middleware/aml.js"), "utf8");
  assert.doesNotMatch(src, /function isKyc|kycLevel \|\|/);
  assert.match(src, /isKycVerified \} = require\("\.\.\/services\/transactions\/shared\/transactionEligibility"\)/);
});
