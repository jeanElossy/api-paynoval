"use strict";

/** Mêmes exemples que `paynoval-backend/tests/recipientEmailPrivacy.test.js` : les deux masques doivent rester identiques. */

const test = require("node:test");
const assert = require("node:assert/strict");
const { maskEmail } = require("../src/utils/maskEmail");

for (const [email, masked] of [
  ["Awa.Kone@Example.com", "aw******@example.com"],
  ["ab@example.com", "ab**@example.com"],
  ["a@example.com", "a**@example.com"],
  ["pas-un-email", ""],
  [null, ""],
]) {
  test(`masque partagé avec le backend : ${email}`, () => assert.equal(maskEmail(email), masked));
}
