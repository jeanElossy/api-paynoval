"use strict";

/**
 * Code de validation du payeur (`handlers/payerCode.js`), filtre des consignes
 * mobile money (`providers/nextAction.js`), plafond (`payerCodeLimiter.js`).
 *
 * Ce qui est figé :
 *   - seul le propriétaire d'un dépôt en cours, accepté par l'opérateur, peut
 *     transmettre un code ; une opération d'autrui est « introuvable » ;
 *   - la réponse dit « en cours », jamais « réussi » : aucun argent ne bouge ;
 *   - les refus sont neutres (opérateur), jamais le prestataire technique ;
 *   - le code n'apparaît dans aucun journal ni aucune réponse.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  submitPayerCode,
  resendPayerCode,
  submitGuestPayerCode,
} = require("../../src/services/transactions/handlers/payerCode");
const { sanitizeMobileMoneyNextAction } = require("../../src/services/transactions/providers/nextAction");
const { payerCodeKey, PAYER_CODE_LIMITS } = require("../../src/middleware/payerCodeLimiter");

const SRC = path.join(__dirname, "../../src");

const depositTx = (over = {}) => ({
  _id: "tx1",
  userId: "u1",
  flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  status: "processing",
  provider: "orange",
  providerReference: "col_1",
  mode: "live",
  ...over,
});

function deps({ tx = depositTx(), authorize, resend } = {}) {
  const calls = { authorize: [], adapters: [] };
  return {
    calls,
    findTransaction: async () => tx,
    getAdapter: (args) => {
      calls.adapters.push(args);
      return {
        authorizeCollection: async (input) => {
          calls.authorize.push(input);
          return typeof authorize === "function" ? authorize(input) : authorize || { outcome: "ok", status: "processing" };
        },
        resendCollectionOtp: async () => resend || { outcome: "ok", code: null },
      };
    },
  };
}

test("propriétaire, dépôt en cours : code transmis, réponse « en cours », jamais « réussi »", async () => {
  const d = deps();
  const out = await submitPayerCode({ userId: "u1", transactionId: "tx1", otp: " 123456 " }, d);

  assert.equal(out.success, true);
  assert.equal(out.status, "processing");
  assert.equal(out.transactionId, "tx1");
  assert.deepEqual(d.calls.authorize, [{ providerReference: "col_1", otp: "123456" }]);
  assert.deepEqual(d.calls.adapters[0], { rail: "mobilemoney", provider: "orange", mode: "live" });
  assert.equal(JSON.stringify(out).includes("123456"), false, "le code n'est jamais renvoyé");
});

test("opération d'autrui : « introuvable », aucun appel à l'opérateur", async () => {
  const d = deps();
  await assert.rejects(() => submitPayerCode({ userId: "u2", transactionId: "tx1", otp: "123456" }, d), {
    status: 404,
    code: "TRANSACTION_NOT_FOUND",
  });
  await assert.rejects(() => submitPayerCode({ userId: null, transactionId: "tx1", otp: "123456" }, d), {
    code: "TRANSACTION_NOT_FOUND",
  });
  assert.equal(d.calls.authorize.length, 0);
});

test("aucun code attendu : retrait, dépôt réglé, ordre pas encore accepté ⇒ 409", async () => {
  for (const tx of [
    depositTx({ flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" }),
    depositTx({ status: "confirmed" }),
    depositTx({ providerReference: null }),
  ]) {
    const d = deps({ tx });
    await assert.rejects(() => submitPayerCode({ userId: "u1", transactionId: "tx1", otp: "123456" }, d), {
      status: 409,
      code: "PAYER_CODE_NOT_EXPECTED",
    });
    assert.equal(d.calls.authorize.length, 0);
  }
});

test("format invalide : refusé AVANT l'opérateur", async () => {
  const d = deps();
  for (const otp of ["12", "abcdef", "123456789", "", null]) {
    await assert.rejects(() => submitPayerCode({ userId: "u1", transactionId: "tx1", otp }, d), {
      code: "PAYER_CODE_INVALID",
    });
  }
  assert.equal(d.calls.authorize.length, 0);
});

test("refus de l'opérateur : messages NEUTRES ; issue inconnue ⇒ 503 réessayable", async () => {
  const cases = [
    [{ outcome: "refused", code: "otp_invalid" }, 422, "PAYER_CODE_INVALID"],
    [{ outcome: "refused", code: "otp_not_expected" }, 409, "PAYER_CODE_NOT_EXPECTED"],
    [{ outcome: "refused", code: "weird" }, 422, "PAYER_CODE_REFUSED"],
    [{ outcome: "uncertain", code: "TIMEOUT" }, 503, "PAYER_CODE_UNAVAILABLE"],
  ];

  for (const [authorize, status, code] of cases) {
    await assert.rejects(
      () => submitPayerCode({ userId: "u1", transactionId: "tx1", otp: "123456" }, deps({ authorize })),
      (err) => {
        assert.equal(err.status, status);
        assert.equal(err.code, code);
        assert.equal(/monerails/i.test(err.message), false, err.message);
        return true;
      }
    );
  }
});

test("renvoi du code : même contrôle du propriétaire", async () => {
  assert.equal((await resendPayerCode({ userId: "u1", transactionId: "tx1" }, deps())).success, true);
  await assert.rejects(() => resendPayerCode({ userId: "u2", transactionId: "tx1" }, deps()), {
    code: "TRANSACTION_NOT_FOUND",
  });
});

test("invité de cagnotte : encaissement en attente seulement, toujours en production", async () => {
  const intent = { reference: "COL-1", rail: "mobilemoney", status: "pending", provider: "mtn", providerReference: "col_9" };
  const calls = [];
  const guestDeps = (i) => ({
    findCollectionIntent: async () => i,
    getAdapter: (args) => {
      calls.push(args);
      return { authorizeCollection: async () => ({ outcome: "ok" }) };
    },
  });

  const out = await submitGuestPayerCode({ reference: "COL-1", otp: "4321" }, guestDeps(intent));
  assert.equal(out.collection, "COL-1");
  assert.deepEqual(calls[0], { rail: "mobilemoney", provider: "mtn", mode: "live" });

  await assert.rejects(() => submitGuestPayerCode({ reference: "COL-1", otp: "4321" }, guestDeps(null)), {
    code: "TRANSACTION_NOT_FOUND",
  });
  await assert.rejects(
    () => submitGuestPayerCode({ reference: "COL-1", otp: "4321" }, guestDeps({ ...intent, status: "succeeded" })),
    { code: "PAYER_CODE_NOT_EXPECTED" }
  );
  await assert.rejects(
    () => submitGuestPayerCode({ reference: "COL-1", otp: "4321" }, guestDeps({ ...intent, rail: "card" })),
    { code: "PAYER_CODE_NOT_EXPECTED" }
  );
});

test("consigne au payeur : types fermés, champs nommés, adresse https seulement", () => {
  assert.deepEqual(sanitizeMobileMoneyNextAction({ type: "mobile_money_otp", ussdCode: "#144*82#", message: "x" }), {
    type: "mobile_money_otp",
    ussdCode: "#144*82#",
  });
  assert.deepEqual(sanitizeMobileMoneyNextAction({ type: "mobile_money_approval", ussdCode: "<script>" }), {
    type: "mobile_money_approval",
    ussdCode: null,
  });
  assert.deepEqual(sanitizeMobileMoneyNextAction({ type: "mobile_money_redirect", url: "http://pay.example/x" }), {
    type: "mobile_money_redirect_unavailable",
  });
  assert.deepEqual(
    sanitizeMobileMoneyNextAction({ type: "mobile_money_redirect", url: "https://user:pw@pay.example/x" }),
    { type: "mobile_money_redirect_unavailable" }
  );
  assert.equal(sanitizeMobileMoneyNextAction({ type: "redirect_to_url", url: "https://x" }), null);
  assert.equal(sanitizeMobileMoneyNextAction(null), null);
});

test("plafond : par compte ET par opération (client), par encaissement (invité) ; bornes", () => {
  assert.equal(payerCodeKey({ user: { _id: "u1" }, body: { transactionId: "tx1" } }, "submit"), "submit:u:u1:tx1");
  assert.equal(payerCodeKey({ params: { reference: "COL-1" }, body: {} }, "resend"), "resend:c:COL-1");
  assert.deepEqual(
    [PAYER_CODE_LIMITS.submit.max, PAYER_CODE_LIMITS.resend.max, PAYER_CODE_LIMITS.submit.windowMs],
    [5, 3, 15 * 60 * 1000]
  );
});

test("câblage : identité prouvée + plafond sur la route client ; jeton interne + plafond sur la route invité", () => {
  const routes = fs.readFileSync(path.join(SRC, "routes/transactionsRoutes.js"), "utf8");
  assert.match(
    routes,
    /"\/payer-code",\s*protect,\s*requireProvenUser,\s*payerCodeLimiter\("submit"\)/,
    "la route client exige l'identité prouvée puis le plafond"
  );
  assert.match(routes, /"\/payer-code-resend",\s*protect,\s*requireProvenUser,\s*payerCodeLimiter\("resend"\)/);

  const collections = fs.readFileSync(path.join(SRC, "routes/collectionRoutes.js"), "utf8");
  assert.match(collections, /"\/:reference\/payer-code",\s*verifyInternalToken,\s*payerCodeLimiter\("submit"\)/);
  assert.match(collections, /"\/:reference\/payer-code-resend",\s*verifyInternalToken,\s*payerCodeLimiter\("resend"\)/);

  // Le cœur ne journalise jamais le code.
  const core = fs.readFileSync(path.join(SRC, "services/transactions/handlers/payerCode.js"), "utf8");
  // `otp` (paramètre) et `code` (valeur contrôlée) ne figurent dans aucun appel
  // du journal ; `error.code` (le code de REFUS) est permis.
  const LEAK = /logger\.[a-z]+\?\.\([^)]*(?:\botp\b|(?<![.\w])code\s*[,}]|:\s*code\b(?![\w.]))/;
  assert.doesNotMatch(core, LEAK);
  assert.match('logger.info?.("x", { userId, otp })', LEAK, "l'expression doit attraper une fuite");
  assert.match('logger.warn?.("x", { value: code })', LEAK);
});
