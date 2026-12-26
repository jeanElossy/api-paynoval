"use strict";

/**
 * Numéros de test (2026-12-26) : en mode test, Monerails refuse un vrai numéro
 * ivoirien. Vrai adaptateur, vrai client et vraie configuration ; seule la réponse
 * du réseau est jouée, et c'est la demande HTTP ENVOYÉE qui est lue.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMonerailsAdapter } = require("../../src/providers/mobilemoney/monerailsAdapter");
const { getMonerailsClient } = require("../../src/providers/monerails/monerailsClient");

const { TEST_PHONE_NUMBERS } = require("../../src/providers/monerails/monerailsRules");
const { COUNTRY_RULES } = require("../../src/services/transactions/handlers/corridorValidation");
const { COUNTRY_DIAL } = require("../../src/utils/phone");

/** Tous les pays où l'app envoie du mobile money, avec leurs opérateurs. */
const SERVED = Object.values(COUNTRY_RULES).filter((rule) => rule.mobileOperators.length);
const localPhone = (iso) => `+${COUNTRY_DIAL[iso].dial}${"0799999999".slice(-COUNTRY_DIAL[iso].localMax)}`;

const TEST = { APP_ENV: "staging", MONERAILS_API_KEY: "mr_test_SECRETKEY0001" };
const LIVE = { APP_ENV: "production", MONERAILS_API_KEY: "mr_live_SECRETKEY0001" };

const deposit = (country, phone, operator = "wave") => ({
  txReference: "PNV-DEP001", amount: 5000, currency: "XOF", country, operator, sender: { phone, name: "Awa Koné" },
});
const payout = (country, phone, operator = "orange") => ({
  txReference: "PNV-OUT001", amount: 5000, currency: "XOF", country, operator, recipient: { phone, name: "Awa Koné" },
});

/** Envoie l'ordre et rend le numéro parti, le journal et le résultat. */
async function send(env, kind, input) {
  const logs = [];
  let body;
  const http = {
    async request(config) {
      body = config.data;
      return { status: 201, data: { id: "obj_1", status: "pending", livemode: env === LIVE || env.APP_ENV === "production" }, headers: {} };
    },
  };
  const adapter = createMonerailsAdapter({
    getClient: () => getMonerailsClient({ env, http }),
    logger: { info: (...line) => logs.push(line), warn() {}, error() {} },
  });
  const result = await adapter[kind](input);
  return { phone: body?.phone ?? body?.recipient?.phone, body, logs, result };
}

test("mode test : le vrai numéro est remplacé, pour chaque opérateur ivoirien", async () => {
  for (const operator of ["orange", "mtn", "moov", "wave"]) {
    const input = deposit("CI", "+2250700000009", operator);
    const sent = await send(TEST, "collect", input);
    assert.equal(sent.phone, "2252100000001", operator);
    assert.equal(sent.body.operator, operator.toUpperCase());
    assert.equal(sent.result.ok, true);
    assert.equal(input.sender.phone, "+2250700000009", "la transaction garde le vrai numéro");
  }
});

test("mode test : retrait et transfert aussi, avec le Mali et le Niger", async () => {
  assert.equal((await send(TEST, "payout", payout("CI", "+2250500000009"))).phone, "2252100000001");
  assert.equal((await send(TEST, "payout", payout("ML", "+22370000009"))).phone, "22300000001");
  assert.equal((await send(TEST, "payout", payout("NE", "+22790000009", "airtel"))).phone, "22700000001");
  const { body } = await send(TEST, "payout", payout("CI", "+2250500000009"));
  assert.deepEqual(body.recipient, { type: "mobile_money", name: "Awa Koné", phone: "2252100000001", operator: "ORANGE", country: "CI" });
});

test("⚠️ PRODUCTION : le vrai numéro part toujours tel quel, réglage de test posé ou non", async () => {
  for (const env of [LIVE, { ...LIVE, MONERAILS_TEST_PHONE_RESULT: "failure" }]) {
    for (const [country, phone] of [["CI", "2250700000009"], ["ML", "22370000009"], ["NE", "22790000009"]]) {
      const operator = country === "NE" ? "airtel" : "orange";
      assert.equal((await send(env, "collect", deposit(country, `+${phone}`, operator))).phone, phone);
      const out = await send(env, "payout", payout(country, `+${phone}`, operator));
      assert.equal(out.phone, phone);
      assert.deepEqual(out.logs, []);
    }
  }
});

test("⚠️ clé et environnement contradictoires : rien ne part", async () => {
  for (const env of [{ ...LIVE, APP_ENV: "staging" }, { ...TEST, APP_ENV: "production" }]) {
    await assert.rejects(() => send(env, "collect", deposit("CI", "+2250700000009")), { status: 503 });
  }
});

test("un échec se joue par le réglage ; une valeur illisible vaut « réussi »", async () => {
  const phoneWith = async (value) => (await send({ ...TEST, MONERAILS_TEST_PHONE_RESULT: value }, "collect", deposit("CI", "+2250700000009"))).phone;
  assert.equal(await phoneWith(" Failure "), "2252100000003");
  assert.equal(await phoneWith("echec"), "2252100000001");
});

test("un numéro de test saisi tel quel ne change pas", async () => {
  assert.equal((await send(TEST, "collect", deposit("CI", "+2252100000003"))).phone, "2252100000003");
});

test("⚠️ chaque pays de l'app a son numéro de test : un vrai numéro y serait refusé", () => {
  assert.deepEqual(Object.keys(TEST_PHONE_NUMBERS).sort(), SERVED.map((rule) => rule.iso).sort());
});

test("les cinq pays confirmés par Monerails : numéro réussi, puis numéro échoué", async () => {
  const confirmed = {
    SN: ["221700000001", "221700000003"],
    BJ: ["22900000001", "22900000003"],
    TG: ["22800000001", "22800000003"],
    BF: ["22660000001", "22660000003"],
    GW: ["245000000001", "245000000003"],
  };
  for (const [iso, [success, failure]] of Object.entries(confirmed)) {
    const operator = SERVED.find((rule) => rule.iso === iso).mobileOperators[0];
    const order = payout(iso, localPhone(iso), operator);
    const sent = await send(TEST, "payout", order);
    assert.equal(sent.result.ok, true, iso);
    assert.equal(sent.phone, success, iso);
    assert.equal((await send({ ...TEST, MONERAILS_TEST_PHONE_RESULT: "failure" }, "payout", order)).phone, failure, iso);
  }
});

test("tous les pays et tous leurs opérateurs : le bon numéro en test, le vrai en production", async () => {
  for (const { iso, mobileOperators } of SERVED) {
    const real = localPhone(iso);
    for (const operator of mobileOperators) {
      const order = payout(iso, real, operator);
      assert.equal((await send(TEST, "payout", order)).phone, TEST_PHONE_NUMBERS[iso].success, `${iso} ${operator}`);
      assert.equal((await send(LIVE, "payout", order)).phone, real.slice(1), `${iso} ${operator} en production`);
    }
  }
});

test("le remplacement s'écrit au journal, sans aucun numéro", async () => {
  const { logs } = await send(TEST, "collect", deposit("CI", "+2250700000009"));
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /MODE TEST/);
  assert.doesNotMatch(JSON.stringify(logs), /\d{8}/);
});

test("⚠️ dépôt, retrait et transfert de l'app, par la vraie fonction d'envoi", async (t) => {
  const axios = require("axios");
  const { executeMobileMoneyPayout, startMobileMoneyCollection } = require("../../src/services/transactions/providers/mobilemoneyExecutor");
  const before = { ...process.env };
  let world = "test";
  let body;
  t.mock.method(axios, "request", async (config) => {
    body = config.data;
    return { status: 201, data: { id: "obj_1", status: "pending", livemode: world === "live" }, headers: {} };
  });
  t.after(() => {
    for (const key of Object.keys(TEST)) before[key] === undefined ? delete process.env[key] : (process.env[key] = before[key]);
  });

  const tx = (extra, country) => ({
    _id: "64ab64ab64ab64ab64ab64ab", reference: "PNV-1", mode: "live", provider: "orange", amountSource: 5000, currencySource: "XOF",
    amountTarget: 5000, currencyTarget: "XOF", metadata: { corridorLock: { sourceCountry: country, targetCountry: country }, ...extra },
  });
  const mine = "+2250700000009";
  const orders = {
    dépôt: [startMobileMoneyCollection, tx({ externalSource: { operator: "orange", phoneNumber: mine, senderName: "Awa Koné" } }, "cote d'ivoire"), "2252100000001"],
    retrait: [executeMobileMoneyPayout, tx({ externalRecipient: { operator: "orange", phoneNumber: mine, recipientName: "Awa Koné" } }, "cote d'ivoire"), "2252100000001"],
    transfert: [executeMobileMoneyPayout, tx({ externalRecipient: { operator: "orange", phoneNumber: "+22370000009", recipientName: "Moussa Diop" } }, "mali"), "22300000001"],
  };

  for (const [env, inTest] of [[TEST, true], [LIVE, false]]) {
    Object.assign(process.env, env);
    world = inTest ? "test" : "live";
    for (const [name, [run, transaction, testPhone]] of Object.entries(orders)) {
      const real = (transaction.metadata.externalSource || transaction.metadata.externalRecipient).phoneNumber;
      const result = await run({ transaction });
      assert.equal(result.ok, true, `${name} : ${result.errorCode}`);
      assert.equal(body.phone ?? body.recipient.phone, inTest ? testPhone : real.slice(1), `${name}, clé ${world}`);
    }
  }
});
