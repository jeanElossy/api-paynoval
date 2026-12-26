"use strict";

/**
 * Montants minimum et maximum par opérateur (2026-12-25).
 *
 * Le nom des champs n'est pas dans la documentation publique de Monerails : une
 * forme inconnue doit rendre INCONNU, jamais un chiffre supposé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { limitsOfOperator, findOperator, fieldNames } = require("../../src/providers/monerails/operatorLimits");
const { createMonerailsClient, MonerailsModeMismatchError } = require("../../src/providers/monerails/monerailsClient");
const { createMonerailsAdapter } = require("../../src/providers/mobilemoney/monerailsAdapter");
const { OUTCOMES, MINOR_UNIT_FACTOR } = require("../../src/providers/monerails/monerailsRules");

const WAVE = { object: "operator", code: "WAVE", name: "Wave", country: "CI", currency: "XOF", authorization: ["redirect"] };
const listOf = (...data) => ({ object: "list", data });

test("écritures plausibles : globales, par sens, imbriquées", () => {
  const expected = { min: 100, max: 1500000 };
  for (const fields of [
    { min_amount: 100, max_amount: 1500000 },
    { minimum_amount: 100, maximum_amount: 1500000 },
    { limits: { min: 100, max: 1500000 } },
    { payout: { min_amount: 100, max_amount: 1500000 } },
    { limits: { payout: { min: 100, max: 1500000 } } },
    { payout_min_amount: 100, payout_max_amount: 1500000 },
  ]) {
    assert.deepEqual(limitsOfOperator({ ...WAVE, ...fields }, "payout", "XOF"), expected, JSON.stringify(fields));
  }
});

test("le sens demandé passe avant la valeur générale", () => {
  const item = { ...WAVE, min_amount: 100, max_amount: 2000000, collection: { min_amount: 200, max_amount: 500000 } };
  assert.deepEqual(limitsOfOperator(item, "collection", "XOF"), { min: 200, max: 500000 });
  assert.deepEqual(limitsOfOperator(item, "payout", "XOF"), { min: 100, max: 2000000 });
});

test("⚠️ absent, illisible, contradictoire ou inversé ⇒ inconnu, jamais zéro", () => {
  for (const fields of [
    {},
    { min_amount: "100", max_amount: 5000 },
    { min_amount: 100.5 },
    { min_amount: -1, max_amount: 5000 },
    { min_amount: 9000, max_amount: 5000 },
    { max_amount: 0 },
    { min_amount: 100, minimum_amount: 200 },
  ]) {
    assert.equal(limitsOfOperator({ ...WAVE, ...fields }, "payout", "XOF"), null, JSON.stringify(fields));
  }
  assert.deepEqual(limitsOfOperator({ ...WAVE, min_amount: 100 }, "payout", "XOF"), { min: 100, max: null });
});

test("unités mineures converties selon la devise", () => {
  assert.equal(MINOR_UNIT_FACTOR.XOF, 1);
  const currency = Object.keys(MINOR_UNIT_FACTOR).find((c) => MINOR_UNIT_FACTOR[c] === 100);
  assert.deepEqual(limitsOfOperator({ min_amount: 10000, max_amount: 500000 }, "payout", currency), { min: 100, max: 5000 });
});

test("jamais l'opérateur d'un autre pays ou d'une autre devise ; un doublon ⇒ inconnu", () => {
  const target = { code: "WAVE", country: "CI", currency: "XOF" };
  assert.equal(findOperator(listOf({ ...WAVE, country: "SN" }), target), null);
  assert.equal(findOperator(listOf({ ...WAVE, currency: "GNF" }), target), null);
  assert.equal(findOperator(listOf(WAVE, { ...WAVE }), target), null);
  assert.equal(findOperator(listOf({ ...WAVE, code: "MTN" }, WAVE), target), WAVE);
});

test("le journal ne reçoit que des NOMS de champs", () => {
  assert.deepEqual(fieldNames(listOf({ code: "SECRET-VALUE", limits: { min: 777 } })), ["code", "limits", "limits.min"]);
});

const httpClient = (data) => {
  const calls = [];
  const http = { request: async (config) => (calls.push(config), { status: 200, data, headers: {} }) };
  return { calls, client: createMonerailsClient({ apiKey: "mr_test_X", expectedLivemode: false, timeoutMs: 15000, http }) };
};

test("client : la liste passe sans `livemode` ; un autre monde est refusé", async () => {
  const ok = httpClient(listOf(WAVE));
  const res = await ok.client.listOperators({ country: "CI", currency: "XOF" });
  assert.equal(res.outcome, OUTCOMES.OK);
  assert.deepEqual(ok.calls[0].params, { country: "CI", currency: "XOF" });
  assert.equal(ok.calls[0].timeout, 15000, "la lecture n'est plus coupée à 3 s");

  await assert.rejects(httpClient(listOf({ ...WAVE, livemode: true })).client.listOperators({}), MonerailsModeMismatchError);
  // L'exception ne vaut QUE pour cette liste : un objet financier sans `livemode` lève toujours.
  await assert.rejects(httpClient(listOf({ id: "col_1" })).client.listCollectionsByReference("PNV-1"), MonerailsModeMismatchError);
});

function adapterWith(reply, deps = {}) {
  const state = { now: 1_800_000_000_000, calls: 0, logs: [], reply };
  const log = (level) => (message, context) => state.logs.push({ level, message, context });
  const listOperators = async () => {
    state.calls += 1;
    return typeof state.reply === "function" ? state.reply() : state.reply;
  };
  const adapter = createMonerailsAdapter({
    getConfig: () => ({}),
    getClient: () => ({ client: { listOperators }, cfg: {} }),
    now: () => state.now,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
    ...deps,
  });
  const ask = (over = {}) => adapter.amountLimits({ operator: "wave", country: "CI", currency: "XOF", direction: "payout", ...over });
  return { state, ask };
}

const ok = (...items) => ({ outcome: OUTCOMES.OK, data: listOf(...items) });

test("adaptateur : une seule lecture pour dix demandes, relue après 10 minutes", async () => {
  const { state, ask } = adapterWith(ok({ ...WAVE, min_amount: 100, max_amount: 5000 }));
  const answers = await Promise.all(Array.from({ length: 10 }, () => ask()));
  assert.deepEqual(answers[9], { min: 100, max: 5000 });
  assert.equal(state.calls, 1);
  state.now += 11 * 60 * 1000;
  await ask();
  assert.equal(state.calls, 2);
});

test("⚠️ prestataire lent : le client n'attend pas, la lecture continue et sert au suivant", async () => {
  let answer;
  const slow = () => new Promise((resolve) => { answer = resolve; });
  const { state, ask } = adapterWith(slow, { operatorsWaitMs: 5 });

  assert.equal(await ask(), null, "inconnu à temps ⇒ rien d'affiché ni de bloqué");
  answer(ok({ ...WAVE, min_amount: 100, max_amount: 5000 }));
  assert.deepEqual(await ask(), { min: 100, max: 5000 });
  assert.equal(state.calls, 1, "une seule lecture");
  assert.equal(state.logs.filter((l) => l.level === "warn").length, 0);
});

test("adaptateur : panne ⇒ dernière valeur gardée 1 h, puis inconnue ; jamais une exception", async () => {
  const { state, ask } = adapterWith(ok({ ...WAVE, min_amount: 100, max_amount: 5000 }));
  await ask();
  state.reply = { outcome: OUTCOMES.UNCERTAIN, error: { code: "TIMEOUT" } };
  state.now += 11 * 60 * 1000;
  assert.deepEqual(await ask(), { min: 100, max: 5000 });
  await ask();
  assert.equal(state.calls, 2, "pas de nouvel essai pendant la minute qui suit un échec");
  state.now += 60 * 60 * 1000;
  assert.equal(await ask(), null);
});

test("adaptateur : clé absente (exception immédiate) ⇒ inconnu, et la demande suivante réessaie plus tard", async () => {
  let attempts = 0;
  const clock = { now: 0 };
  const adapter = createMonerailsAdapter({
    getClient: () => {
      attempts += 1;
      throw Object.assign(new Error("Monerails indisponible"), { code: "MONERAILS_KEY_MISSING" });
    },
    now: () => clock.now,
    logger: {},
  });
  const ask = () => adapter.amountLimits({ operator: "wave", country: "CI", currency: "XOF", direction: "payout" });
  assert.equal(await ask(), null);
  clock.now += 2 * 60 * 1000;
  assert.equal(await ask(), null);
  assert.equal(attempts, 2);
});

test("adaptateur : forme inconnue ⇒ le journal nomme les champs et la conséquence, sans valeur", async () => {
  const { state, ask } = adapterWith(ok({ ...WAVE, plafond_haut: 424242 }));
  assert.equal(await ask(), null);
  const warning = state.logs.find((l) => l.level === "warn");
  assert.match(warning.message, /CONSÉQUENCE/);
  assert.ok(warning.context.fields.includes("plafond_haut"));
  assert.doesNotMatch(JSON.stringify(state.logs), /424242/);
});

test("adaptateur : opérateur inconnu ⇒ inconnu, sans appel", async () => {
  const { state, ask } = adapterWith(ok(WAVE));
  assert.equal(await ask({ operator: "autre" }), null);
  assert.equal(state.calls, 0);
});
