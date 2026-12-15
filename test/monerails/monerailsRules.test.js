"use strict";

/**
 * Règles pures Monerails (`src/providers/monerails/monerailsRules.js`).
 *
 * Chaque bloc fige une garde du chemin de l'argent : un montant arrondi, un
 * numéro d'un autre pays, une clé du mauvais monde, une signature rejouée ou
 * une réponse incertaine traitée comme un échec doivent faire échouer ce test.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const R = require("../../src/providers/monerails/monerailsRules");

/* ── Clés ─────────────────────────────────────────────────────────────────── */

test("clé : la production n'accepte que mr_live_, le reste que mr_test_", () => {
  const live = "mr_live_abcdefgh1234";
  const testKey = "mr_test_abcdefgh1234";

  assert.equal(R.checkKeyForEnvironment({ apiKey: live, isProduction: true }).ok, true);
  assert.equal(R.checkKeyForEnvironment({ apiKey: testKey, isProduction: false }).ok, true);

  assert.equal(
    R.checkKeyForEnvironment({ apiKey: testKey, isProduction: true }).code,
    "MONERAILS_TEST_KEY_IN_PRODUCTION"
  );
  assert.equal(
    R.checkKeyForEnvironment({ apiKey: live, isProduction: false }).code,
    "MONERAILS_LIVE_KEY_OUTSIDE_PRODUCTION"
  );
  assert.equal(R.checkKeyForEnvironment({ apiKey: "", isProduction: false }).code, "MONERAILS_KEY_MISSING");
  assert.equal(
    R.checkKeyForEnvironment({ apiKey: "sk_live_123456789", isProduction: true }).code,
    "MONERAILS_KEY_MALFORMED"
  );
});

test("clé : aucun message ne cite la clé", () => {
  const apiKey = "mr_test_SECRETSECRET99";
  const r = R.checkKeyForEnvironment({ apiKey, isProduction: true });
  assert.equal(r.message.includes("SECRETSECRET99"), false);
});

/* ── Montants ─────────────────────────────────────────────────────────────── */

test("montants : XOF à l'unité, KES en centièmes, fraction REFUSÉE (jamais arrondie)", () => {
  assert.equal(R.toMinorUnits(10000, "XOF"), 10000);
  assert.equal(R.toMinorUnits("2500", "xof"), 2500);
  assert.equal(R.toMinorUnits(150, "KES"), 15000);

  assert.throws(() => R.toMinorUnits(100.5, "XOF"), { code: "MONERAILS_AMOUNT_NOT_WHOLE" });
  assert.throws(() => R.toMinorUnits(12.34, "GHS"), { code: "MONERAILS_AMOUNT_NOT_WHOLE" });
  assert.throws(() => R.toMinorUnits(0, "XOF"), { code: "MONERAILS_AMOUNT_INVALID" });
  assert.throws(() => R.toMinorUnits(-5, "XOF"), { code: "MONERAILS_AMOUNT_INVALID" });
  assert.throws(() => R.toMinorUnits(null, "XOF"), { code: "MONERAILS_AMOUNT_INVALID" });
  assert.throws(() => R.toMinorUnits(100, "CAD"), { code: "MONERAILS_CURRENCY_UNSUPPORTED" });
  assert.throws(() => R.toMinorUnits(100, ""), { code: "MONERAILS_CURRENCY_UNSUPPORTED" });
});

test("montants : NGN accepté en versement, refusé en encaissement (OpenAPI)", () => {
  assert.equal(R.toMinorUnits(100, "NGN", { allowed: R.PAYOUT_CURRENCIES }), 10000);
  assert.throws(() => R.toMinorUnits(100, "NGN", { allowed: R.COLLECTION_CURRENCIES }), {
    code: "MONERAILS_CURRENCY_UNSUPPORTED",
  });
});

test("montants : retour en unités exact, illisible ⇒ refus", () => {
  assert.equal(R.fromMinorUnits(10000, "XOF"), 10000);
  assert.equal(R.fromMinorUnits(15000, "KES"), 150);
  assert.throws(() => R.fromMinorUnits(1.5, "XOF"), { code: "MONERAILS_AMOUNT_INVALID" });
  assert.throws(() => R.fromMinorUnits(undefined, "XOF"), { code: "MONERAILS_AMOUNT_INVALID" });
});

/* ── Pays, numéros, opérateurs ────────────────────────────────────────────── */

test("pays : ISO-2 ou nom (accents, apostrophe typographique), sinon refus", () => {
  assert.equal(R.normalizeCountry("CI"), "CI");
  assert.equal(R.normalizeCountry("Côte d’Ivoire"), "CI");
  assert.equal(R.normalizeCountry("sénégal"), "SN");
  assert.equal(R.normalizeCountry("Burkina Faso"), "BF");
  assert.throws(() => R.normalizeCountry("Canada"), { code: "MONERAILS_COUNTRY_UNSUPPORTED" });
  assert.throws(() => R.normalizeCountry(""), { code: "MONERAILS_COUNTRY_UNSUPPORTED" });
});

test("numéro : international, sans +, indicatif du pays exigé", () => {
  assert.equal(R.toMonerailsPhone("+225 07 00 00 00 01", "CI"), "2250700000001");
  assert.equal(R.toMonerailsPhone("2252100000001", "CI"), "2252100000001");

  assert.throws(() => R.toMonerailsPhone("+221700000001", "CI"), {
    code: "MONERAILS_PHONE_COUNTRY_MISMATCH",
  });
  // Numéro national : aucun indicatif n'est deviné.
  assert.throws(() => R.toMonerailsPhone("0700000001", "CI"), { code: "MONERAILS_PHONE_INVALID" });
  assert.throws(() => R.toMonerailsPhone("7000000001", "CI"), {
    code: "MONERAILS_PHONE_COUNTRY_MISMATCH",
  });
  assert.throws(() => R.toMonerailsPhone("abc", "CI"), { code: "MONERAILS_PHONE_INVALID" });
});

test("opérateur : table close, alias reconnus, inconnu refusé", () => {
  assert.equal(R.toMonerailsOperator("orange"), "ORANGE");
  assert.equal(R.toMonerailsOperator("Orange_Money_CI"), "ORANGE");
  assert.equal(R.toMonerailsOperator("mtn_momo"), "MTN");
  assert.equal(R.toMonerailsOperator("flooz"), "MOOV");
  assert.equal(R.toMonerailsOperator("wave"), "WAVE");
  // Zone XOF (2026-12-15) : codes de l'API Monerails, couverture lue ce jour-là.
  assert.equal(R.toMonerailsOperator("free"), "FREE");
  assert.equal(R.toMonerailsOperator("tmoney"), "TMONEY");
  assert.equal(R.toMonerailsOperator("celtiis"), "CELTIIS");
  assert.equal(R.toMonerailsOperator("airtel"), "AIRTEL");
  assert.equal(R.toMonerailsOperator("djamo"), "DJAMO");
  assert.deepEqual(Object.keys(R.MOBILE_MONEY_OPERATOR_CATALOG).sort(), [
    "airtel", "amanata", "celtiis", "coris", "djamo", "emoney", "free",
    "moov", "mtn", "nita", "orange", "tmoney", "wave", "zamani",
  ]);
  assert.throws(() => R.toMonerailsOperator("mpesa"), { code: "MONERAILS_OPERATOR_UNSUPPORTED" });
  assert.throws(() => R.toMonerailsOperator(""), { code: "MONERAILS_OPERATOR_UNSUPPORTED" });
});

test("nom du titulaire : exigé (2 à 80), tronqué à 80", () => {
  assert.equal(R.requirePartyName("  Awa   Koné "), "Awa Koné");
  assert.equal(R.requirePartyName("x".repeat(120)).length, 80);
  assert.throws(() => R.requirePartyName(""), { code: "MONERAILS_PARTY_NAME_REQUIRED" });
});

/* ── Référence et idempotence ─────────────────────────────────────────────── */

test("idempotence : même transaction ⇒ même clé ; seul un nouvel essai la change", () => {
  const ref = "PNV-ABC123";
  assert.equal(R.idempotencyKeyFor("payout", ref), "paynoval:payout:PNV-ABC123");
  assert.equal(R.idempotencyKeyFor("payout", ref), R.idempotencyKeyFor("payout", ref, 1));
  assert.equal(R.idempotencyKeyFor("payout", ref, 2), "paynoval:payout:PNV-ABC123:2");
  assert.notEqual(R.idempotencyKeyFor("collection", ref), R.idempotencyKeyFor("payout", ref));
  assert.throws(() => R.idempotencyKeyFor("payout", "réf avec espace"), {
    code: "MONERAILS_REFERENCE_INVALID",
  });
  assert.throws(() => R.idempotencyKeyFor("payout", ref, 0));
});

/* ── Statuts ──────────────────────────────────────────────────────────────── */

test("statuts : seul succeeded est un succès ; inconnu n'est ni succès ni échec", () => {
  assert.equal(R.mapStatus("succeeded"), "completed");
  assert.equal(R.mapStatus("requires_otp"), "processing");
  assert.equal(R.mapStatus("pending"), "processing");
  assert.equal(R.mapStatus("expired"), "failed");
  assert.equal(R.mapStatus("failed"), "failed");
  assert.equal(R.mapStatus("reversed"), "pending");
  assert.equal(R.mapStatus(undefined), "pending");
  // Valeurs génériques de la simulation (adaptateur de simulation).
  assert.equal(R.mapStatus("PENDING"), "processing");
  assert.equal(R.mapStatus("REQUIRES_ACTION"), "processing");

  assert.equal(R.isFinalStatus("payout", "succeeded"), true);
  assert.equal(R.isFinalStatus("payout", "expired"), false);
  assert.equal(R.isFinalStatus("collection", "expired"), true);
});

/* ── Classement des réponses ──────────────────────────────────────────────── */

test("réponses : un délai dépassé ou un 5xx n'est JAMAIS un refus", () => {
  const { OUTCOMES } = R;
  assert.equal(R.classifyResponse({ networkError: true }), OUTCOMES.UNCERTAIN);
  assert.equal(R.classifyResponse({ status: null }), OUTCOMES.UNCERTAIN);
  assert.equal(R.classifyResponse({ status: 500 }), OUTCOMES.UNCERTAIN);
  assert.equal(R.classifyResponse({ status: 503 }), OUTCOMES.UNCERTAIN);
  assert.equal(R.classifyResponse({ status: 429 }), OUTCOMES.UNCERTAIN);
  assert.equal(
    R.classifyResponse({ status: 409, errorCode: "idempotency_key_in_use" }),
    OUTCOMES.UNCERTAIN
  );
  // Un objet EXISTE sous cette clé : surtout pas un refus.
  assert.equal(
    R.classifyResponse({ status: 422, errorCode: "idempotency_key_reused" }),
    OUTCOMES.UNCERTAIN
  );
});

test("réponses : 2xx accepté, 402 solde insuffisant, autres 4xx refusés", () => {
  const { OUTCOMES } = R;
  assert.equal(R.classifyResponse({ status: 201 }), OUTCOMES.OK);
  assert.equal(R.classifyResponse({ status: 202 }), OUTCOMES.OK);
  assert.equal(
    R.classifyResponse({ status: 402, errorCode: "balance_insufficient" }),
    OUTCOMES.INSUFFICIENT_LIQUIDITY
  );
  assert.equal(R.classifyResponse({ status: 400, errorCode: "parameter_invalid" }), OUTCOMES.REFUSED);
  assert.equal(R.classifyResponse({ status: 401 }), OUTCOMES.REFUSED);
  assert.equal(R.classifyResponse({ status: 402, errorCode: "otp_invalid" }), OUTCOMES.REFUSED);
});

/* ── Signature des rappels ────────────────────────────────────────────────── */

const SECRET = "whsec_test_0123456789abcdef";

function sign(body, t, secret = SECRET) {
  return crypto.createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");
}

test("signature : valide, à ±300 s, comparée sur le corps BRUT", () => {
  const body = JSON.stringify({ id: "evt_1", object: "event" });
  const t = 1_800_000_000;
  const header = `t=${t},v1=${sign(body, t)}`;

  assert.deepEqual(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: [SECRET], nowSec: t + 299 }),
    { verified: true }
  );

  // Corps réécrit (même JSON, espacement différent) : refusé.
  assert.equal(
    R.verifyWebhookSignature({
      header,
      rawBody: JSON.stringify({ id: "evt_1", object: "event" }, null, 1),
      secrets: [SECRET],
      nowSec: t,
    }).reason,
    "BAD_SIGNATURE"
  );
});

test("signature : rejeu tardif ou horodatage du futur refusés", () => {
  const body = "{}";
  const t = 1_800_000_000;
  const header = `t=${t},v1=${sign(body, t)}`;

  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: [SECRET], nowSec: t + 301 }).reason,
    "TIMESTAMP_OUT_OF_TOLERANCE"
  );
  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: [SECRET], nowSec: t - 301 }).reason,
    "TIMESTAMP_OUT_OF_TOLERANCE"
  );
});

test("signature : sans secret, sans corps, sans en-tête ou mal formé ⇒ refus", () => {
  const body = "{}";
  const t = 1_800_000_000;
  const header = `t=${t},v1=${sign(body, t)}`;

  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: [], nowSec: t }).reason,
    "MISSING_SECRET"
  );
  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: undefined, secrets: [SECRET], nowSec: t }).reason,
    "MISSING_RAW_BODY"
  );
  assert.equal(
    R.verifyWebhookSignature({ header: "", rawBody: body, secrets: [SECRET], nowSec: t }).reason,
    "MISSING_HEADER"
  );
  assert.equal(
    R.verifyWebhookSignature({ header: "v1=abc", rawBody: body, secrets: [SECRET], nowSec: t }).reason,
    "MALFORMED_HEADER"
  );
  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: ["whsec_autre"], nowSec: t }).reason,
    "BAD_SIGNATURE"
  );
});

test("signature : rotation — l'ancien ET le nouveau secret sont acceptés", () => {
  const body = "{}";
  const t = 1_800_000_000;
  const old = "whsec_ancien_secret_123";
  const header = `t=${t},v1=${sign(body, t, old)},v1=${sign(body, t)}`;

  assert.equal(
    R.verifyWebhookSignature({ header, rawBody: body, secrets: [SECRET, old], nowSec: t }).verified,
    true
  );
  assert.equal(
    R.verifyWebhookSignature({
      header: `t=${t},v1=${sign(body, t, old)}`,
      rawBody: body,
      secrets: [SECRET],
      nowSec: t,
    }).verified,
    false
  );
});

/* ── Action du payeur ─────────────────────────────────────────────────────── */

test("action du payeur : liste blanche, texte du prestataire jamais transmis", () => {
  assert.deepEqual(
    R.sanitizeCollectionNextAction({ type: "customer_approval", message: "<b>x</b>", ussd_code: "*144#" }),
    { type: "mobile_money_approval", ussdCode: "*144#" }
  );
  assert.deepEqual(R.sanitizeCollectionNextAction({ type: "otp", ussd_code: "*1;rm -rf#" }), {
    type: "mobile_money_otp",
    ussdCode: null,
  });
  assert.equal(R.sanitizeCollectionNextAction({ type: "inconnu" }), null);
  assert.equal(R.sanitizeCollectionNextAction(null), null);
});

test("action du payeur : une page opérateur ne s'ouvre que sur un hôte https autorisé", () => {
  const redirectHosts = ["pay.wave.com"];

  assert.deepEqual(
    R.sanitizeCollectionNextAction({ type: "redirect", url: "https://pay.wave.com/c/abc" }, { redirectHosts }),
    { type: "mobile_money_redirect", url: "https://pay.wave.com/c/abc" }
  );
  for (const url of [
    "http://pay.wave.com/c/abc",
    "https://evil.example/c/abc",
    "https://user:pw@pay.wave.com/c",
    "javascript:alert(1)",
  ]) {
    assert.deepEqual(R.sanitizeCollectionNextAction({ type: "redirect", url }, { redirectHosts }), {
      type: "mobile_money_redirect_unavailable",
    });
  }
  // Sans liste d'hôtes : aucune page n'est exposée.
  assert.deepEqual(R.sanitizeCollectionNextAction({ type: "redirect", url: "https://pay.wave.com/c" }), {
    type: "mobile_money_redirect_unavailable",
  });
});

test("code du payeur : 4 à 8 chiffres", () => {
  assert.equal(R.requireOtp(" 123456 "), "123456");
  assert.throws(() => R.requireOtp("12"), { code: "MONERAILS_OTP_INVALID" });
  assert.throws(() => R.requireOtp("12a456"), { code: "MONERAILS_OTP_INVALID" });
});
