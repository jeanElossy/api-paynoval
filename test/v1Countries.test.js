"use strict";

/**
 * V1 COUNTRIES — pinned end to end on the corridor validators.
 *
 * V1 = DEUX PAYS (décision du 2026-11-10) : Côte d'Ivoire et Canada.
 * Comptes : CI, CA. Un transfert se reçoit par mobile money en Côte d'Ivoire
 * (Orange, MTN, Moov, Wave), par carte au Canada. PayNoval ↔ PayNoval entre
 * les deux. Compte ivoirien : dépôt / retrait mobile money seulement ; compte
 * canadien : carte seulement — aucune carte en Afrique (2026-11-03).
 * Les huit pays retirés (États-Unis, France, Royaume-Uni, Belgique,
 * Allemagne, Espagne, Mali, Burkina Faso) sont refusés, chacun, ici.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  COUNTRY_RULES,
  validateInternalPaynovalCorridor,
  validateOutboundExternalCorridor,
  validateInboundExternalCorridor,
} = require("../src/services/transactions/handlers/corridorValidation");

const user = (country, currency, id = "u1") => ({
  _id: id,
  email: `${id}@example.com`,
  country,
  currency,
  accountStatus: "active",
});

const refusedWith = (fn, code) => {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, code, err.message);
    return;
  }
  assert.fail(`expected ${code}`);
};

const ACCOUNTS = [
  ["Canada", "CAD"],
  ["Côte d'Ivoire", "XOF"],
];

const RETIRED = [
  ["USA", "USD", "US"],
  ["France", "EUR", "FR"],
  ["Angleterre", "GBP", "GB"],
  ["Belgique", "EUR", "BE"],
  ["Allemagne", "EUR", "DE"],
  ["Espagne", "EUR", "ES"],
  ["Mali", "XOF", "ML"],
  ["Burkina Faso", "XOF", "BF"],
];

test("two ACCOUNT countries; the XOF zone is a DESTINATION only (2026-12-15)", () => {
  const destinations = ["benin", "burkina faso", "guinee bissau", "mali", "niger", "senegal", "togo"];
  assert.deepEqual(Object.keys(COUNTRY_RULES).sort(), ["benin", "burkina faso", "canada", "cote d'ivoire", "guinee bissau", "mali", "niger", "senegal", "togo"]);
  const opening = Object.entries(COUNTRY_RULES)
    .filter(([, r]) => r.accountOpening === true)
    .map(([k]) => k)
    .sort();
  assert.deepEqual(opening, ["canada", "cote d'ivoire"], "accounts stay in the two V1 countries");
  for (const key of destinations) {
    const r = COUNTRY_RULES[key];
    assert.equal(r.accountOpening, false, key);
    assert.deepEqual(r.depositRails, [], `${key}: no deposit`);
    assert.deepEqual(r.withdrawRails, [], `${key}: no withdrawal`);
    assert.deepEqual(r.transferPayoutRails, ["mobilemoney"], `${key}: mobile money reception only`);
    assert.equal(r.currency, "XOF", key);
  }
});

test("internal transfers between the two account countries, both ways", () => {
  for (const [c1, cur1] of ACCOUNTS) {
    for (const [c2, cur2] of ACCOUNTS) {
      const res = validateInternalPaynovalCorridor({
        sender: user(c1, cur1, "s"),
        receiver: user(c2, cur2, "r"),
        sourceCountry: c1,
        targetCountry: c2,
        currencySource: cur1,
        currencyTarget: cur2,
      });
      assert.equal(res.ok, true, `${c1} -> ${c2}`);
    }
  }
});

test("a retired country can neither send nor receive a PayNoval transfer", () => {
  for (const [country, currency] of [...RETIRED, ["Sénégal", "XOF"]]) {
    refusedWith(
      () =>
        validateInternalPaynovalCorridor({
          sender: user(country, currency, "s"),
          receiver: user("Canada", "CAD", "r"),
          currencySource: currency,
          currencyTarget: "CAD",
        }),
      "SENDER_COUNTRY_NOT_SUPPORTED"
    );
    refusedWith(
      () =>
        validateInternalPaynovalCorridor({
          sender: user("Canada", "CAD", "s"),
          receiver: user(country, currency, "r"),
          currencySource: "CAD",
          currencyTarget: currency,
        }),
      "RECIPIENT_COUNTRY_NOT_SUPPORTED"
    );
  }
});

const momoPayout = (toCountry, phone, operator, sender = user("Canada", "CAD")) =>
  validateOutboundExternalCorridor({
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    body: { destination: "mobilemoney", action: "send", phoneNumber: phone, operator },
    senderUser: sender,
    toCountry,
    currencySource: sender.currency,
    currencyTarget: "XOF",
  });

test("mobile money transfers to Côte d'Ivoire, from either account country, all four operators", () => {
  for (const op of ["orange", "mtn", "moov", "wave"]) {
    assert.equal(momoPayout("Côte d'Ivoire", "+2250701020304", op).ok, true, op);
    assert.equal(momoPayout("Côte d'Ivoire", "+2250701020304", op, user("Côte d'Ivoire", "XOF")).ok, true, op);
  }
});

test("mobile money transfers to the XOF zone (2026-12-15), with an operator served THERE", () => {
  assert.equal(momoPayout("Mali", "+22370102030", "orange").ok, true);
  assert.equal(momoPayout("Burkina Faso", "+22670102030", "moov").ok, true);
  assert.equal(momoPayout("Sénégal", "+221701020304", "orange", user("Côte d'Ivoire", "XOF")).ok, true);
  assert.equal(momoPayout("Togo", "+22890102030", "tmoney").ok, true);
  // An operator of another country is refused, never routed « au cas où ».
  refusedWith(() => momoPayout("Mali", "+22370102030", "wave"), "OPERATOR_NOT_ALLOWED_FOR_COUNTRY");
});

test("no mobile money transfer outside the XOF zone (Cameroun, Ghana)", () => {
  refusedWith(() => momoPayout("Cameroun", "+237670102030", "mtn"), "DESTINATION_COUNTRY_NOT_SUPPORTED");
  refusedWith(() => momoPayout("Ghana", "+233201020304", "mtn"), "DESTINATION_COUNTRY_NOT_SUPPORTED");
});

const cardPayout = (toCountry, cardCountry, currencyTarget, action = "send", sender = user("Canada", "CAD")) =>
  validateOutboundExternalCorridor({
    flow: "PAYNOVAL_TO_CARD_PAYOUT",
    body: { destination: "card", action, cardCountry },
    senderUser: sender,
    toCountry,
    currencySource: sender.currency,
    currencyTarget,
  });

test("card transfers are received in Canada only", () => {
  assert.equal(cardPayout("Canada", "CA", "CAD").ok, true);
  assert.equal(cardPayout("Canada", "CA", "CAD", "withdraw").ok, true);
  for (const [country, , iso] of RETIRED.filter(([, , iso]) => !["ML", "BF"].includes(iso))) {
    refusedWith(() => cardPayout(country, iso, "CAD"), "CARD_COUNTRY_NOT_SUPPORTED");
  }
});

test("no card in Africa: no card transfer to Côte d'Ivoire, no card withdrawal there", () => {
  // Réintroduire la carte dans `COUNTRY_RULES` pour l'Afrique fait échouer ce test.
  refusedWith(() => cardPayout("Côte d'Ivoire", "CI", "XOF"), "PAYOUT_RAIL_NOT_AVAILABLE_FOR_COUNTRY");
  refusedWith(
    () => cardPayout("Côte d'Ivoire", "CI", "XOF", "withdraw", user("Côte d'Ivoire", "XOF")),
    "WITHDRAW_RAIL_NOT_AVAILABLE_FOR_COUNTRY"
  );
  for (const [key, rule] of Object.entries(COUNTRY_RULES)) {
    if (rule.region !== "africa") continue;
    for (const capability of ["transferPayoutRails", "depositRails", "withdrawRails"]) {
      assert.equal(rule[capability].includes("card"), false, `${key} ${capability}`);
    }
  }
});

test("no deposit with a card issued in Côte d'Ivoire", () => {
  refusedWith(
    () =>
      validateInboundExternalCorridor({
        flow: "CARD_TOPUP_TO_PAYNOVAL",
        body: { funds: "card", action: "deposit", sourceCardCountry: "CI" },
        receiverUser: user("Côte d'Ivoire", "XOF"),
        fromCountry: "Côte d'Ivoire",
        currencySource: "XOF",
        currencyTarget: "XOF",
      }),
    "DEPOSIT_RAIL_NOT_AVAILABLE_FOR_COUNTRY"
  );
});

test("deposits: mobile money in Côte d'Ivoire, card in Canada — nothing elsewhere", () => {
  const momo = validateInboundExternalCorridor({
    flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
    body: { funds: "mobilemoney", action: "deposit", phoneNumber: "+2250701020304", operator: "orange" },
    receiverUser: user("Côte d'Ivoire", "XOF"),
    fromCountry: "Côte d'Ivoire",
    currencySource: "XOF",
    currencyTarget: "XOF",
  });
  assert.equal(momo.ok, true);

  const card = validateInboundExternalCorridor({
    flow: "CARD_TOPUP_TO_PAYNOVAL",
    body: { funds: "card", action: "deposit", sourceCardCountry: "CA" },
    receiverUser: user("Canada", "CAD"),
    fromCountry: "Canada",
    currencySource: "CAD",
    currencyTarget: "CAD",
  });
  assert.equal(card.ok, true);

  // Un compte d'un pays retiré ne dépose plus rien.
  refusedWith(
    () =>
      validateInboundExternalCorridor({
        flow: "CARD_TOPUP_TO_PAYNOVAL",
        body: { funds: "card", action: "deposit", sourceCardCountry: "FR" },
        receiverUser: user("France", "EUR"),
        fromCountry: "France",
        currencySource: "EUR",
        currencyTarget: "EUR",
      }),
    "RECEIVER_COUNTRY_NOT_SUPPORTED"
  );
});

test("operators per DESTINATION country = Monerails coverage read on 2026-12-15 (exact)", () => {
  // Source : docs.monerails.com/coverage (« Operator codes ») ; GET /v1/operators fait foi.
  const expected = {
    senegal: ["emoney", "free", "orange", "wave"],
    benin: ["celtiis", "coris", "moov", "mtn"],
    togo: ["moov", "tmoney"],
    "burkina faso": ["moov", "orange", "wave"],
    mali: ["moov", "orange"],
    niger: ["airtel", "amanata", "moov", "nita", "zamani"],
    "guinee bissau": ["orange"],
  };
  for (const [key, ops] of Object.entries(expected)) {
    assert.deepEqual([...COUNTRY_RULES[key].mobileOperators].sort(), ops, key);
  }
  // Côte d'Ivoire : les quatre historiques + Djamo (canoniques, hors alias).
  const ci = new Set(COUNTRY_RULES["cote d'ivoire"].mobileOperators);
  for (const op of ["orange", "mtn", "moov", "wave", "djamo"]) assert.ok(ci.has(op), op);
});

test("the 14 catalogue operators survive provider resolution (no QUOTE_MISMATCH with the locked quote)", () => {
  const { resolveProviderForFlow } = require("../src/services/transactions/handlers/flowHelpers");
  const { MOBILE_MONEY_OPERATOR_CATALOG } = require("../src/providers/monerails/monerailsRules");
  for (const op of Object.keys(MOBILE_MONEY_OPERATOR_CATALOG)) {
    assert.equal(resolveProviderForFlow("PAYNOVAL_TO_MOBILEMONEY_PAYOUT", { provider: op }), op, op);
    assert.equal(resolveProviderForFlow("MOBILEMONEY_COLLECTION_TO_PAYNOVAL", { operator: op }), op, op);
  }
  assert.equal(resolveProviderForFlow("PAYNOVAL_TO_MOBILEMONEY_PAYOUT", { provider: "mpesa" }), "mobilemoney");
});
