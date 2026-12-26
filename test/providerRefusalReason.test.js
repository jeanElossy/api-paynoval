"use strict";

/**
 * POURQUOI UN PRESTATAIRE A REFUSÉ (2026-12-25)
 *
 * Constaté en ligne : un dépôt refusé en 400 ne laissait voir sa raison nulle
 * part. Le journal écrivait `"code":"[REDACTED]"` et la transaction ne gardait
 * que le code neutre. Le vrai adaptateur et le vrai exécuteur sont exécutés ;
 * seul l'appel réseau est remplacé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { redactSensitive } = require("../src/utils/redactSensitive");
const { toClientTransaction } = require("../src/models/transactionSerializer");
const { sanitizeExecutionResult } = require("../src/services/transactions/handlers/submitExternalExecution");

const refusal = (error, status = 400) => ({ status, headers: {}, data: { error } });
const REFUSED = { type: "invalid_request_error", code: "test_phone_required", message: "Use +22507000001 for Awa", param: "phone", request_id: "req_25665d6a54b1422a8158" };

async function deposit(t, response) {
  const axios = require("axios");
  const saved = { request: axios.request, key: process.env.MONERAILS_API_KEY };
  t.after(() => {
    axios.request = saved.request;
    if (saved.key === undefined) delete process.env.MONERAILS_API_KEY;
    else process.env.MONERAILS_API_KEY = saved.key;
  });
  process.env.MONERAILS_API_KEY = "mr_test_essaiessaiessai";
  axios.request = async () => response;

  const { startMobileMoneyCollection } = require("../src/services/transactions/providers/mobilemoneyExecutor");
  return startMobileMoneyCollection({
    req: {},
    transaction: {
      _id: "64f1a2b3c4d5e6f7a8b9c0d1", mode: "live", flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL", provider: "orange", reference: "PNV-1",
      amountSource: 25000, currencySource: "XOF",
      metadata: { corridorLock: { sourceCountry: "CI" }, externalSource: { phoneNumber: "+2250700000001", operator: "orange", senderName: "Awa Test" } },
    },
  });
}

test("un dépôt refusé garde la raison technique, et le code neutre pour l'app", async (t) => {
  const kept = sanitizeExecutionResult(await deposit(t, refusal(REFUSED)));
  assert.equal(kept.ok, false);
  assert.equal(kept.errorCode, "OPERATOR_REFUSED");
  assert.deepEqual(
    [kept.providerCode, kept.providerParam, kept.providerHttpStatus, kept.providerRequestId],
    ["test_phone_required", "phone", 400, "req_25665d6a54b1422a8158"]
  );
  // La phrase du prestataire cite un numéro et un nom : elle n'est jamais gardée.
  assert.doesNotMatch(JSON.stringify(kept), /Awa|22507/);
});

test("une valeur qui n'a pas la forme d'un nom technique n'est pas gardée", async (t) => {
  const odd = { code: "+2250700000001", param: "Awa Koné", request_id: "0700000001" };
  const kept = sanitizeExecutionResult(await deposit(t, refusal(odd)));
  assert.equal(kept.errorCode, "OPERATOR_REFUSED");
  for (const field of ["providerCode", "providerParam", "providerRequestId"]) assert.equal(kept[field], undefined, field);
});

test("un dépôt accepté ne porte aucune raison de refus", async (t) => {
  const data = { id: "col_1", object: "collection", status: "pending", livemode: false, amount: 25000, currency: "XOF", client_reference: "PNV-1" };
  const kept = sanitizeExecutionResult(await deposit(t, { status: 201, headers: {}, data }));
  assert.equal(kept.ok, true);
  assert.equal("providerCode" in kept || "providerHttpStatus" in kept, false);
});

test("le propriétaire de la transaction ne reçoit jamais cette raison", async (t) => {
  const execution = { providerResponse: sanitizeExecutionResult(await deposit(t, refusal(REFUSED))) };
  const seen = toClientTransaction({ reference: "PNV-1", failure: { reason: "OPERATOR_REFUSED" }, metadata: { execution } });
  assert.equal(seen.failure.reason, "OPERATOR_REFUSED");
  assert.doesNotMatch(JSON.stringify(seen), /test_phone_required|req_/);
});

test("journal : un nom d'erreur se lit, un code à usage unique reste masqué", () => {
  for (const code of ["test_phone_required", "LIMIT_ROLLING_24H", "CLAIM_SMS_HTTP_503", "ECONNREFUSED", "TIMEOUT"]) {
    assert.equal(redactSensitive({ code }).code, code);
  }
  for (const code of ["123456", 123456, "0000", "ABCD2345EF", "A_123456", "12_34", "secret", "a b_c", `a_${"b".repeat(70)}`]) {
    assert.equal(redactSensitive({ code }).code, "[REDACTED]", String(code));
  }
  // La règle ne vaut que pour `code` : aucun autre champ secret ne s'ouvre.
  for (const key of ["otp", "password", "securityAnswer", "validationCode", "token"]) {
    assert.equal(redactSensitive({ [key]: "mon_mot_secret" })[key], "[REDACTED]", key);
  }
});
