"use strict";

/** Réponse secrète d'un transfert (2026-12-30). Mêmes exemples que `utils/secretAnswer.test.js` dans l'app. */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { assertSecretQuestion, visibleFacts, weakAnswer } = require("../src/services/security/secretQuestion");

const KNOWN = ["Awa Koné", "awa.kone@example.com", "+2250749490835"];
const EXAMPLES = [
  ["Bouaké", null], ["Le Grand Marché", null], ["1987", null], ["Mangue verte", null], ["Kon", null], ["Ali", null],
  ["", "tooShort"], ["ab", "tooShort"], ["a/b", "tooShort"], ["  x ", "tooShort"],
  ["1234", "tooSimple"], ["1-2-3-4", "tooSimple"], ["987654", "tooSimple"], ["0000", "tooSimple"], ["AAA", "tooSimple"], ["123", "tooSimple"], ["Oui", "tooSimple"], ["Réponse", "tooSimple"], ["...", "tooSimple"],
  ["ville", "inQuestion"], ["RENCONTRE", "inQuestion"],
  ["Awa", "known"], ["kone", "known"], ["awa kone", "known"], ["0749490835", "known"], ["490835", "known"], ["awa.kone@example.com", "known"],
];

for (const [answer, expected] of EXAMPLES) {
  test(`« ${answer} » : ${expected || "acceptée"}`, () => {
    assert.equal(weakAnswer({ question: "Dans quelle ville notre rencontre ?", answer, known: KNOWN }), expected);
  });
}

test("refus nommé, sans répéter la réponse", () => {
  assert.throws(
    () => assertSecretQuestion({ question: "Notre plat ?", answer: "Awa", known: KNOWN }),
    (e) => e.status === 400 && e.code === "SECURITY_ANSWER_WEAK" && e.reason === "known" && !/awa/i.test(e.message)
  );
  assert.throws(() => assertSecretQuestion({ question: "a?", answer: "Bouaké" }), { code: "SECURITY_QUESTION_INVALID" });
  assert.doesNotThrow(() => assertSecretQuestion({ question: "Notre plat ?", answer: "Attiéké", known: KNOWN }));
});

test("noms, e-mails et numéros des deux personnes, sans trou", () => {
  assert.deepEqual(visibleFacts({ fullName: "Awa Koné", email: "a@b.c" }, null, { name: "Jo Ba", phone: "+1", phoneNumber: "+2" }), ["Awa Koné", "a@b.c", "Jo Ba", "+1", "+2"]);
});

test("câblage : contrôlée avant le prix et avant l'empreinte, dans les deux parcours", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "../src/services/transactions/handlers", f), "utf8");
  const internal = read("initiateInternal.js");
  const external = read("initiateExternalTransactions.js");
  for (const src of [internal, external]) {
    const at = src.indexOf("assertSecretQuestion({ question: q, answer: aRaw");
    assert.ok(at > 0 && at < src.indexOf("hashSecurityAnswer(aRaw)"));
  }
  assert.match(internal, /known: visibleFacts\(senderUser, receiver\)/);
  assert.match(external, /if \(questionExigee\) \{[\s\S]{0,200}assertSecretQuestion\(/);
});
