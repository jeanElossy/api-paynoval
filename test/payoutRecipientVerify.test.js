"use strict";

/**
 * ============================================================================
 * NOM DU TITULAIRE AVANT L'ENVOI — LES RÈGLES QUI DOIVENT TENIR (2026-12-12)
 * ============================================================================
 *
 * Décision de l'utilisateur : lien de réclamation INCHANGÉ, plus le nom du
 * titulaire du numéro, vérifié chez l'opérateur et montré MASQUÉ à
 * l'expéditeur avant l'envoi.
 *
 * Chaque test échoue si l'on réintroduit la faute qu'il garde (règle B.5) :
 * un nom inventé, un « vérifié » supposé, un nom complet qui sort, un numéro
 * dans un journal, un plafond contourné par le jeton de service, un scénario
 * de simulation consommé par la consultation, un compte live servi par
 * l'opérateur fictif.
 *
 * Logique pure et doublures seulement : aucune connexion, aucun réseau.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { MemoryStore } = require("express-rate-limit");

const rules = require("../src/services/payoutRecipients/recipientNameRules");
const { verifyPayoutRecipient } = require("../src/services/payoutRecipients/recipientVerificationService");
const lookupMod = require("../src/providers/mobilemoney/accountNameLookup");
const scenario = require("../src/providers/sandbox/sandboxScenario");
const { makeSandboxAdapter } = require("../src/providers/sandbox/sandboxAdapters");
const selector = require("../src/providers/providerSelector");
const {
  createRecipientVerifyLimiter,
  RECIPIENT_VERIFY_LIMIT,
  recipientVerifyKey,
} = require("../src/middleware/recipientVerifyLimiter");
const requireProvenUser = require("../src/middleware/requireProvenUser");
const { createSharedLimiterStore } = require("../src/services/sharedLimiterStore");

const SRC = path.join(__dirname, "..", "src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const REAL_MM = {
  orange: require("../src/providers/mobilemoney/orangeAdapter"),
  mtn: require("../src/providers/mobilemoney/mtnAdapter"),
  moov: require("../src/providers/mobilemoney/moovAdapter"),
  wave: require("../src/providers/mobilemoney/waveAdapter"),
};
const VISA = require("../src/providers/card/visaDirectAdapter");

function silentLogger() {
  const calls = { info: [], warn: [], error: [] };
  return {
    calls,
    info: (msg, meta) => calls.info.push({ msg, meta }),
    warn: (msg, meta) => calls.warn.push({ msg, meta }),
    error: (msg, meta) => calls.error.push({ msg, meta }),
    debug: () => {},
  };
}

/* ========================================================================== */
/* 1. Masquage du nom — prénom en entier, initiale du nom                     */
/* ========================================================================== */

test("masquage : « Awa Koné » devient « AWA K. » — jamais le nom de famille entier", () => {
  assert.equal(rules.maskHolderName({ firstName: "Awa", lastName: "Koné" }), "AWA K.");
  assert.equal(rules.maskHolderName({ firstName: "awa", lastName: "kone" }), "AWA K.");
  // B.5 : rendre le nom complet ferait apparaître « KONÉ ».
  assert.doesNotMatch(rules.maskHolderName({ firstName: "Awa", lastName: "Koné" }), /KON/);
});

test("masquage : prénoms composés gardés entiers, noms composés réduits à une initiale", () => {
  assert.equal(rules.maskHolderName({ firstName: "Marie-Claire", lastName: "Kouassi" }), "MARIE-CLAIRE K.");
  assert.equal(rules.maskHolderName({ firstName: "Jean Pierre", lastName: "N'Guessan" }), "JEAN PIERRE N.");
  assert.equal(rules.maskHolderName({ firstName: "Awa", lastName: "de la Fontaine" }), "AWA D.");
  assert.equal(rules.maskHolderName({ firstName: "Awa", lastName: "'Bamba" }), "AWA B.");
});

test("masquage : accents conservés, forme décomposée ramenée en NFC", () => {
  assert.equal(rules.maskHolderName({ firstName: "Aïcha", lastName: "Ébrié" }), "AÏCHA É.");
  // « É » écrit en deux caractères (E + accent combinant) : un seul à l'écran.
  const decomposed = rules.maskHolderName({ firstName: "Élodie", lastName: "Émery" });
  assert.equal(decomposed, "ÉLODIE É.");
  assert.equal(decomposed.normalize("NFC"), decomposed);
});

test("masquage : nom complet seul — premier mot et initiale du dernier, le milieu disparaît", () => {
  assert.equal(rules.maskHolderName({ fullName: "Awa Marie Koné" }), "AWA K.");
  assert.equal(rules.maskHolderName({ fullName: "  awa   koné  " }), "AWA K.");
});

test("masquage : un seul morceau connu — on rend ce qu'on a, rien d'inventé", () => {
  assert.equal(rules.maskHolderName({ firstName: "Awa" }), "AWA");
  assert.equal(rules.maskHolderName({ lastName: "Koné" }), "K.");
  assert.equal(rules.maskHolderName({ fullName: "Awa" }), "AWA");
});

test("masquage : nom vide ou inexploitable ⇒ null, jamais un nom fabriqué", () => {
  for (const holder of [{}, null, undefined, { fullName: "   " }, { firstName: "123", lastName: "<>" }, { fullName: "--- ..." }]) {
    assert.equal(rules.maskHolderName(holder), null, JSON.stringify(holder));
  }
});

test("masquage : un nom venu de l'opérateur est nettoyé et borné", () => {
  const out = rules.maskHolderName({ firstName: "<b>Awa</b>", lastName: "Koné\u0000" });
  assert.doesNotMatch(out, /[<>\u0000]/);
  const long = rules.maskHolderName({ firstName: "A".repeat(200), lastName: "Koné" });
  assert.ok(Array.from(long.split(" ")[0]).length <= rules.MAX_FIRST_NAME_CHARS);
});

/* ========================================================================== */
/* 2. Entrée — forme, numéro international, périmètre de COUNTRY_RULES         */
/* ========================================================================== */

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return { code: err.code, status: err.status, message: err.message };
  }
  return null;
}

test("entrée valide : numéro ivoirien, alias d'opérateur ramenés au nom canonique", () => {
  assert.deepEqual(
    rules.normalizeVerifyInput({ rail: "mobilemoney", provider: "orange", phone: "+225 07 00 49 59 52" }),
    { rail: "mobilemoney", provider: "orange", phoneE164: "+2250700495952", country: "cote d'ivoire" }
  );
  const p = (provider, rail = "mobilemoney") =>
    rules.normalizeVerifyInput({ rail, provider, phone: "+2250700495952" }).provider;
  assert.equal(p("Orange Money"), "orange");
  assert.equal(p("MTN_MOMO"), "mtn");
  assert.equal(p("flooz"), "moov");
  assert.equal(p("wave", "mobile_money"), "wave");
});

test("entrée invalide ⇒ 400 INVALID_REQUEST (champ absent, non textuel, trop long)", () => {
  const bad = [
    null,
    [],
    "x",
    {},
    { rail: "mobilemoney", provider: "orange" },
    { rail: "mobilemoney", provider: "orange", phone: 2250700495952 },
    { rail: "mobilemoney", provider: { $ne: null }, phone: "+2250700495952" },
    { rail: "mobilemoney", provider: "orange", phone: "+" + "2".repeat(64) },
    { rail: "  ", provider: "orange", phone: "+2250700495952" },
  ];
  for (const body of bad) {
    const e = codeOf(() => rules.normalizeVerifyInput(body));
    assert.equal(e?.code, "INVALID_REQUEST", JSON.stringify(body));
    assert.equal(e.status, 400);
  }
});

test("numéro invalide ⇒ 400 RECIPIENT_PHONE_INVALID — format local refusé, aucun indicatif deviné", () => {
  for (const phone of ["0700495952", "+225", "+2250700495", "+22507004959521", "abc"]) {
    const e = codeOf(() => rules.normalizeVerifyInput({ rail: "mobilemoney", provider: "orange", phone }));
    assert.equal(e?.code, "RECIPIENT_PHONE_INVALID", phone);
    assert.equal(e.status, 400);
  }
});

test("périmètre = COUNTRY_RULES : pays non desservi en mobile money ⇒ 422 DESTINATION_COUNTRY_NOT_SUPPORTED", () => {
  // Sénégal, Mali, Burkina Faso (retirés de COUNTRY_RULES le 2026-11-10), Canada (carte seulement).
  for (const phone of ["+221771234567", "+22370123456", "+22670123456", "+14165551234"]) {
    const e = codeOf(() => rules.normalizeVerifyInput({ rail: "mobilemoney", provider: "orange", phone }));
    assert.equal(e?.code, "DESTINATION_COUNTRY_NOT_SUPPORTED", phone);
    assert.equal(e.status, 422);
  }
});

test("le périmètre SUIT COUNTRY_RULES : un pays ajouté ouvre ses seuls opérateurs", () => {
  const withMali = {
    mali: {
      transferPayoutRails: ["mobilemoney"],
      callingCodes: ["223"],
      mobileOperators: ["orange", "orange_money", "moov", "moov_money"],
    },
  };
  const ok = rules.normalizeVerifyInput(
    { rail: "mobilemoney", provider: "moov", phone: "+22370123456" },
    { countryRules: withMali }
  );
  assert.equal(ok.country, "mali");
  // Wave n'opère pas au Mali : refusé, jamais ramené à un autre opérateur.
  const e = codeOf(() =>
    rules.normalizeVerifyInput({ rail: "mobilemoney", provider: "wave", phone: "+22370123456" }, { countryRules: withMali })
  );
  assert.equal(e?.code, "OPERATOR_NOT_ALLOWED_FOR_COUNTRY");
});

test("rail hors périmètre ⇒ 422 PAYOUT_RAIL_NOT_SUPPORTED ; opérateur inconnu ⇒ 422 PAYOUT_PROVIDER_NOT_SUPPORTED", () => {
  for (const rail of ["paynoval", "internal", "bank", "stripe"]) {
    const e = codeOf(() => rules.normalizeVerifyInput({ rail, provider: "orange", phone: "+2250700495952" }));
    assert.equal(e?.code, "PAYOUT_RAIL_NOT_SUPPORTED", rail);
    assert.equal(e.status, 422);
  }
  for (const [rail, provider] of [["mobilemoney", "airtel"], ["mobilemoney", "mobilemoney"], ["card", "stripe"], ["card", "orange"]]) {
    const e = codeOf(() => rules.normalizeVerifyInput({ rail, provider, phone: "+14165551234" }));
    assert.equal(e?.code, "PAYOUT_PROVIDER_NOT_SUPPORTED", `${rail}/${provider}`);
  }
});

test("carte : numéro international générique (celui qui reçoit le lien), prestataire Visa Direct", () => {
  assert.deepEqual(
    rules.normalizeVerifyInput({ rail: "card", provider: "visa-direct", phone: "+1 (416) 555-1234" }),
    { rail: "card", provider: "visa_direct", phoneE164: "+14165551234", country: null }
  );
});

test("un message d'erreur ne cite jamais le numéro reçu (il est journalisé par le gestionnaire)", () => {
  const phone = "+221771234567";
  for (const body of [
    { rail: "mobilemoney", provider: "orange", phone },
    { rail: "mobilemoney", provider: "orange", phone: "0771234567" },
    { rail: "mobilemoney", provider: "airtel", phone },
  ]) {
    const e = codeOf(() => rules.normalizeVerifyInput(body));
    assert.ok(e, "une erreur était attendue");
    assert.doesNotMatch(e.message, /771234567/);
  }
});

/* ========================================================================== */
/* 3. Verdict — seul un « trouvé » explicite avec un nom vaut « vérifié »      */
/* ========================================================================== */

test("verdict : capacité absente ou forme inattendue ⇒ UNSUPPORTED, jamais « vérifié »", () => {
  for (const r of [undefined, null, {}, { supported: false }, { supported: "true", outcome: "FOUND", holder: { firstName: "Awa" } }]) {
    assert.deepEqual(rules.toVerifyResponse(r), { verified: false, reason: "UNSUPPORTED" }, JSON.stringify(r));
  }
});

test("verdict : trouvé avec un nom ⇒ vérifié et MASQUÉ ; le nom complet ne sort pas", () => {
  const out = rules.toVerifyResponse({ supported: true, outcome: "FOUND", holder: { firstName: "Awa", lastName: "Koné" } });
  assert.deepEqual(out, { verified: true, holderNameMasked: "AWA K." });
  assert.doesNotMatch(JSON.stringify(out), /Kon|KON/);
});

test("verdict : trouvé SANS nom exploitable ⇒ UNAVAILABLE (jamais « vérifié » à vide)", () => {
  for (const holder of [undefined, {}, { fullName: "  " }]) {
    assert.deepEqual(rules.toVerifyResponse({ supported: true, outcome: "FOUND", holder }), {
      verified: false,
      reason: "UNAVAILABLE",
    });
  }
});

test("verdict : introuvable, indisponible, issue inconnue", () => {
  assert.deepEqual(rules.toVerifyResponse({ supported: true, outcome: "NOT_FOUND" }), { verified: false, reason: "NOT_FOUND" });
  assert.deepEqual(rules.toVerifyResponse({ supported: true, outcome: "UNAVAILABLE" }), { verified: false, reason: "UNAVAILABLE" });
  assert.deepEqual(rules.toVerifyResponse({ supported: true, outcome: "MAYBE" }), { verified: false, reason: "UNAVAILABLE" });
});

/* ========================================================================== */
/* 4. Adaptateurs réels — inactifs tant que l'opérateur n'est pas contracté    */
/* ========================================================================== */

test("chaque adaptateur (mobile money ET carte) expose la capacité lookupAccountName", () => {
  for (const [name, adapter] of Object.entries({ ...REAL_MM, visa_direct: VISA })) {
    assert.equal(typeof adapter.lookupAccountName, "function", name);
  }
});

test("production aujourd'hui : aucun opérateur contracté ⇒ { supported: false } partout, sans appel réseau", async () => {
  for (const prefix of Object.values(lookupMod.MOBILE_MONEY_LOOKUP_PREFIXES)) {
    assert.equal(process.env[`${prefix}_NAME_LOOKUP_ENABLED`], undefined, `${prefix} : précondition du test`);
  }
  for (const [name, adapter] of Object.entries(REAL_MM)) {
    assert.deepEqual(await adapter.lookupAccountName({ phoneE164: "+2250700495952" }), { supported: false }, name);
  }
  assert.deepEqual(await VISA.lookupAccountName({ phoneE164: "+14165551234" }), { supported: false });
});

function fakeHttp(responder) {
  const calls = [];
  const http = async (opts) => {
    calls.push(opts);
    return responder(opts);
  };
  return { http, calls };
}

const FULL_ENV = Object.freeze({
  ORANGE_NAME_LOOKUP_ENABLED: "true",
  ORANGE_BASE_URL: "https://op.example/api/",
  ORANGE_API_KEY: "key-not-a-real-secret",
  ORANGE_NAME_LOOKUP_PATH: "/accountholder/{msisdn}/basicuserinfo",
});

function lookupWith(env, responder, logger = silentLogger()) {
  const { http, calls } = fakeHttp(responder);
  const fn = lookupMod.createAccountNameLookup({ provider: "orange", envPrefix: "ORANGE", getEnv: () => env, http, logger });
  return { fn, calls, logger };
}

test("accès opérateur complets mais activation NON déclarée ⇒ inactif : seule la décision explicite ouvre", async () => {
  const { ORANGE_NAME_LOOKUP_ENABLED, ...withoutFlag } = FULL_ENV;
  assert.equal(ORANGE_NAME_LOOKUP_ENABLED, "true");
  for (const env of [withoutFlag, { ...withoutFlag, ORANGE_NAME_LOOKUP_ENABLED: "false" }, { ...withoutFlag, ORANGE_NAME_LOOKUP_ENABLED: "oui" }]) {
    const { fn, calls } = lookupWith(env, () => ({ status: 200, data: { firstName: "Awa", lastName: "Koné" } }));
    assert.deepEqual(await fn({ phoneE164: "+2250700495952" }), { supported: false });
    assert.equal(calls.length, 0);
  }
});

test("mode simulé d'un VRAI adaptateur (<OPÉRATEUR>_MOCK) : jamais de faux nom pour un compte réel", async () => {
  const { fn, calls } = lookupWith({ ...FULL_ENV, ORANGE_MOCK: "true" }, () => ({ status: 200, data: { firstName: "Faux" } }));
  assert.deepEqual(await fn({ phoneE164: "+2250700495952" }), { supported: false });
  assert.equal(calls.length, 0);
});

test("activation incomplète : capacité inactive, et le démarrage nomme les variables manquantes (sans valeur)", async () => {
  const env = { ORANGE_NAME_LOOKUP_ENABLED: "true", ORANGE_BASE_URL: "https://op.example", ORANGE_API_KEY: "s3cr3t-value" };
  const { fn, calls } = lookupWith(env, () => ({ status: 200, data: {} }));
  assert.deepEqual(await fn({ phoneE164: "+2250700495952" }), { supported: false });
  assert.equal(calls.length, 0);

  const lines = lookupMod.formatNameLookupReadiness(lookupMod.describeNameLookupReadiness(env));
  const text = lines.join("\n");
  assert.match(text, /AUCUN opérateur actif/);
  assert.match(text, /CONSÉQUENCE/);
  assert.match(text, /ORANGE_NAME_LOOKUP_PATH/);
  assert.doesNotMatch(text, /s3cr3t-value/);
});

test("appel réel configuré : forme de l'appel (msisdn sans « + », jeton porteur, délai, statut non levé)", async () => {
  const { fn, calls } = lookupWith(FULL_ENV, () => ({ status: 200, data: { given_name: "Awa", family_name: "Koné" } }));
  const out = await fn({ phoneE164: "+2250700495952" });

  assert.deepEqual(out, { supported: true, outcome: "FOUND", holder: { firstName: "Awa", lastName: "Koné", fullName: "" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "get");
  assert.equal(calls[0].url, "https://op.example/api/accountholder/2250700495952/basicuserinfo");
  assert.equal(calls[0].headers.Authorization, "Bearer key-not-a-real-secret");
  assert.equal(calls[0].timeout, lookupMod.DEFAULT_TIMEOUT_MS);
  assert.equal(calls[0].validateStatus(500), true);
});

test("appel réel : 404 ou « pas de titulaire » ⇒ NOT_FOUND ; panne ou réponse vide ⇒ UNAVAILABLE", async () => {
  const cases = [
    [() => ({ status: 404, data: {} }), "NOT_FOUND"],
    [() => ({ status: 200, data: { found: false } }), "NOT_FOUND"],
    [() => ({ status: 200, data: { status: "ACCOUNT_NOT_FOUND" } }), "NOT_FOUND"],
    [() => ({ status: 200, data: {} }), "UNAVAILABLE"],
    [() => ({ status: 503, data: { message: "down" } }), "UNAVAILABLE"],
    [() => ({ status: 401, data: {} }), "UNAVAILABLE"],
    [() => { throw Object.assign(new Error("timeout of 5000ms"), { code: "ECONNABORTED" }); }, "UNAVAILABLE"],
  ];
  for (const [responder, expected] of cases) {
    const { fn } = lookupWith(FULL_ENV, responder);
    const out = await fn({ phoneE164: "+2250700495952" });
    assert.equal(out.supported, true);
    assert.equal(out.outcome, expected);
    assert.equal(out.holder, undefined);
  }
});

test("appel réel en échec : le journal porte l'opérateur et un code, jamais le numéro", async () => {
  const { fn, logger } = lookupWith(FULL_ENV, () => ({ status: 503, data: {} }));
  await fn({ phoneE164: "+2250700495952" });
  assert.equal(logger.calls.warn.length, 1);
  assert.deepEqual(Object.keys(logger.calls.warn[0].meta).sort(), ["errorCode", "provider"]);
  assert.doesNotMatch(JSON.stringify(logger.calls.warn), /0700495952/);
});

/* ========================================================================== */
/* 5. Simulation — scénario LU (jamais consommé), nom fictif déterministe      */
/* ========================================================================== */

test("scénario → issue : introuvable, indisponible, sinon trouvé — valeurs de LOOKUP_OUTCOMES", () => {
  const plan = (outcome) => scenario.planNameLookupOutcome({ scenario: { outcome, confirmationDelaySeconds: 1 } });
  assert.equal(plan("invalid_destination"), rules.LOOKUP_OUTCOMES.NOT_FOUND);
  assert.equal(plan("timeout"), rules.LOOKUP_OUTCOMES.UNAVAILABLE);
  for (const o of ["success", "failure", "pending", "insufficient_funds"]) {
    assert.equal(plan(o), rules.LOOKUP_OUTCOMES.FOUND, o);
  }
  assert.equal(scenario.planNameLookupOutcome({}), rules.LOOKUP_OUTCOMES.FOUND);
});

test("nom fictif : déterministe par numéro, tiré des listes de simulation", () => {
  const a = scenario.sandboxHolderName("+2250700495952");
  assert.deepEqual(scenario.sandboxHolderName("+225 07 00 49 59 52"), a);
  assert.ok(scenario.SANDBOX_FIRST_NAMES.includes(a.firstName));
  assert.ok(scenario.SANDBOX_LAST_NAMES.includes(a.lastName));

  const distinct = new Set();
  for (let i = 0; i < 20; i += 1) {
    const h = scenario.sandboxHolderName(`+22507004959${String(i).padStart(2, "0")}`);
    distinct.add(`${h.firstName} ${h.lastName}`);
  }
  assert.ok(distinct.size > 1, "deux numéros doivent pouvoir donner deux noms");
});

function sandboxDeps(scenarioValue) {
  const peeked = [];
  return {
    peeked,
    deps: {
      peekScenario: async (userId) => {
        peeked.push(userId);
        return scenarioValue;
      },
      // B.5 : la consultation ne doit JAMAIS consommer le scénario.
      loadScenario: async () => {
        throw new Error("takeScenario appelé par la vérification du nom");
      },
      scheduleProviderEvent: async () => {
        throw new Error("aucun ordre ne doit partir");
      },
    },
  };
}

test("adaptateur de simulation : nom fictif, scénario lu SANS être consommé", async () => {
  const { deps, peeked } = sandboxDeps(scenario.DEFAULT_SCENARIO);
  const sbx = makeSandboxAdapter({ rail: "mobilemoney", realAdapter: REAL_MM.orange, deps });
  const out = await sbx.lookupAccountName({ phoneE164: "+2250700495952", userId: "u1", mode: "sandbox" });

  assert.equal(out.supported, true);
  assert.equal(out.outcome, "FOUND");
  assert.deepEqual(out.holder, scenario.sandboxHolderName("+2250700495952"));
  assert.deepEqual(peeked, ["u1"]);
  assert.match(rules.toVerifyResponse(out).holderNameMasked, /^[\p{Lu}' -]+ \p{Lu}\.$/u);
});

test("adaptateur de simulation : scénarios « introuvable » et « service indisponible »", async () => {
  for (const [outcome, expected] of [["invalid_destination", "NOT_FOUND"], ["timeout", "UNAVAILABLE"]]) {
    const { deps } = sandboxDeps({ outcome, confirmationDelaySeconds: 3, applyTo: "next" });
    const sbx = makeSandboxAdapter({ rail: "mobilemoney", realAdapter: REAL_MM.mtn, deps });
    const out = await sbx.lookupAccountName({ phoneE164: "+2250500000000", userId: "u1", mode: "sandbox" });
    assert.deepEqual(out, { supported: true, outcome: expected });
  }
});

test("adaptateur de simulation : refuse un compte live ; carte non vérifiable", async () => {
  const { deps } = sandboxDeps(scenario.DEFAULT_SCENARIO);
  const sbx = makeSandboxAdapter({ rail: "mobilemoney", realAdapter: REAL_MM.wave, deps });
  await assert.rejects(() => sbx.lookupAccountName({ phoneE164: "+2250700495952", userId: "u1", mode: "live" }), {
    code: "MODE_MISMATCH",
  });

  const card = makeSandboxAdapter({ rail: "card", realAdapter: VISA, deps });
  assert.deepEqual(await card.lookupAccountName({ phoneE164: "+14165551234", userId: "u1", mode: "sandbox" }), {
    supported: false,
  });
});

/* ========================================================================== */
/* 6. Sélecteur — le mode, obligatoire, choisit le monde                       */
/* ========================================================================== */

test("sélecteur : mode absent ⇒ MODE_REQUIRED, jamais « live » par défaut", async () => {
  for (const mode of [undefined, null, "", "LIVE"]) {
    await assert.rejects(
      () => selector.lookupAccountName({ rail: "mobilemoney", provider: "orange", mode, phoneE164: "+2250700495952" }),
      { code: "MODE_REQUIRED" }
    );
  }
});

test("sélecteur : un compte de simulation n'atteint jamais l'opérateur réel", () => {
  const adapter = selector.getProviderAdapter({ rail: "mobilemoney", provider: "orange", mode: "sandbox", appEnv: "development" });
  assert.equal(adapter.sandbox, true);
  assert.notEqual(adapter.lookupAccountName, REAL_MM.orange.lookupAccountName);
});

test("sélecteur : compte live → adaptateur réel (inactif aujourd'hui) ; refusé dans l'environnement de simulation", async () => {
  assert.deepEqual(
    await selector.lookupAccountName({
      rail: "mobilemoney",
      provider: "orange",
      mode: "live",
      phoneE164: "+2250700495952",
      appEnv: "development",
    }),
    { supported: false }
  );
  await assert.rejects(
    () =>
      selector.lookupAccountName({ rail: "mobilemoney", provider: "orange", mode: "live", phoneE164: "+2250700495952", appEnv: "sandbox" }),
    { code: "REAL_RAIL_FORBIDDEN_IN_SANDBOX" }
  );
  assert.deepEqual(
    await selector.lookupAccountName({ rail: "card", provider: "visa_direct", mode: "sandbox", phoneE164: "+14165551234", appEnv: "development" }),
    { supported: false }
  );
});

/* ========================================================================== */
/* 7. Service — mode du compte, journal réduit à l'identifiant et au résultat */
/* ========================================================================== */

test("service : le mode vient du compte (base Users), l'entrée canonique part à l'adaptateur", async () => {
  const seen = [];
  const logger = silentLogger();
  const out = await verifyPayoutRecipient({
    user: { _id: "64b000000000000000000001", mode: "sandbox" },
    body: { rail: "mobile_money", provider: "Orange Money", phone: "+225 07 00 49 59 52" },
    lookup: async (args) => {
      seen.push(args);
      return { supported: true, outcome: "FOUND", holder: { firstName: "Awa", lastName: "Koné" } };
    },
    logger,
  });

  assert.deepEqual(out, { verified: true, holderNameMasked: "AWA K." });
  assert.deepEqual(seen, [
    { rail: "mobilemoney", provider: "orange", mode: "sandbox", phoneE164: "+2250700495952", userId: "64b000000000000000000001" },
  ]);
});

test("service : journal = identifiant du compte + code de résultat, ni numéro ni nom (B.4)", async () => {
  const logger = silentLogger();
  await verifyPayoutRecipient({
    user: { _id: "u1", mode: "live" },
    body: { rail: "mobilemoney", provider: "mtn", phone: "+2250500000001" },
    lookup: async () => ({ supported: true, outcome: "FOUND", holder: { firstName: "Awa", lastName: "Koné" } }),
    logger,
  });

  assert.equal(logger.calls.info.length, 1);
  assert.deepEqual(logger.calls.info[0].meta, { userId: "u1", outcome: "VERIFIED" });
  const all = JSON.stringify(logger.calls);
  assert.doesNotMatch(all, /0500000001|Awa|AWA|Kon/);
});

test("service : mode illisible ou entrée invalide ⇒ refus AVANT toute consultation", async () => {
  let called = 0;
  const lookup = async () => {
    called += 1;
    return { supported: false };
  };
  await assert.rejects(
    () => verifyPayoutRecipient({ user: { _id: "u1" }, body: { rail: "mobilemoney", provider: "orange", phone: "+2250700495952" }, lookup, logger: silentLogger() }),
    { code: "MODE_REQUIRED" }
  );
  await assert.rejects(
    () => verifyPayoutRecipient({ user: { _id: "u1", mode: "live" }, body: { rail: "paynoval", provider: "x", phone: "+2250700495952" }, lookup, logger: silentLogger() }),
    { code: "PAYOUT_RAIL_NOT_SUPPORTED" }
  );
  assert.equal(called, 0);
});

test("service : une panne n'est PAS déguisée en réponse d'opérateur (règle B.1)", async () => {
  await assert.rejects(
    () =>
      verifyPayoutRecipient({
        user: { _id: "u1", mode: "sandbox" },
        body: { rail: "mobilemoney", provider: "orange", phone: "+2250700495952" },
        lookup: async () => {
          throw Object.assign(new Error("base injoignable"), { status: 503 });
        },
        logger: silentLogger(),
      }),
    /base injoignable/
  );
});

/* ========================================================================== */
/* 8. Plafond par compte — 20 / heure, aucune exemption du jeton de service    */
/* ========================================================================== */

function fakeReq(userId, extraHeaders = {}) {
  return {
    ip: "10.0.0.1",
    method: "POST",
    headers: { "x-internal-token": "gateway-token", ...extraHeaders },
    app: { get: () => false },
    user: userId ? { _id: userId } : undefined,
  };
}

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    headersSent: false,
    writableEnded: false,
    body: null,
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
    on() {},
  };
}

async function hit(limiter, req) {
  const res = fakeRes();
  let passed = false;
  await limiter(req, res, () => {
    passed = true;
  });
  return { passed, res };
}

test("plafond par défaut : 20 consultations par heure", () => {
  assert.equal(RECIPIENT_VERIFY_LIMIT.max, 20);
  assert.equal(RECIPIENT_VERIFY_LIMIT.windowMs, 60 * 60 * 1000);
});

test("plafond : au-delà, 429 RECIPIENT_VERIFY_RATE_LIMITED avec Retry-After — même avec le jeton de service", async () => {
  const logger = silentLogger();
  const limiter = createRecipientVerifyLimiter({ store: new MemoryStore(), max: 3, logger });

  for (let i = 0; i < 3; i += 1) assert.equal((await hit(limiter, fakeReq("u1"))).passed, true);

  const { passed, res } = await hit(limiter, fakeReq("u1"));
  assert.equal(passed, false);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, "RECIPIENT_VERIFY_RATE_LIMITED");
  assert.ok(Number(res.headers["retry-after"]) >= 1);
  assert.ok(res.body.retryAfterSec >= 1);
  assert.deepEqual(logger.calls.warn[0].meta, { userId: "u1", outcome: "RECIPIENT_VERIFY_RATE_LIMITED" });
});

test("plafond : compté PAR COMPTE, pas par adresse (tout arrive de la passerelle)", async () => {
  const limiter = createRecipientVerifyLimiter({ store: new MemoryStore(), max: 2, logger: silentLogger() });
  await hit(limiter, fakeReq("u1"));
  await hit(limiter, fakeReq("u1"));
  assert.equal((await hit(limiter, fakeReq("u1"))).passed, false);
  // Même adresse (celle de la passerelle), autre compte : non affecté.
  assert.equal((await hit(limiter, fakeReq("u2"))).passed, true);
  assert.equal(recipientVerifyKey(fakeReq("u9")), "u:u9");
});

test("plafond : aucune exemption du jeton interne dans le source du limiteur", () => {
  const src = stripComments(read("middleware/recipientVerifyLimiter.js"));
  assert.doesNotMatch(src, /skip\s*:/);
  assert.doesNotMatch(src, /internal/i);
});

/* ========================================================================== */
/* 9. Identité prouvée, magasin partagé, câblage                               */
/* ========================================================================== */

function runMiddleware(mw, req) {
  let outcome;
  mw(req, {}, (err) => {
    outcome = err || "next";
  });
  return outcome;
}

test("identité seulement ASSERTÉE par un service, ou absente ⇒ 401 USER_TOKEN_REQUIRED", () => {
  const asserted = runMiddleware(requireProvenUser, { user: { _id: "u1" }, auth: { assertedIdentity: true } });
  assert.equal(asserted.status, 401);
  assert.equal(asserted.code, "USER_TOKEN_REQUIRED");

  const gateway = runMiddleware(requireProvenUser, { user: { _id: null, role: "gateway" }, auth: { internal: true } });
  assert.equal(gateway.code, "USER_TOKEN_REQUIRED");

  assert.equal(runMiddleware(requireProvenUser, { user: { _id: "u1" }, auth: { assertedIdentity: false } }), "next");
});

test("magasin : Redis absent ⇒ mémoire, ANNONCÉ avec sa conséquence", () => {
  const logger = silentLogger();
  const { store, shared } = createSharedLimiterStore({ prefix: "rl:tx-core-recipient-verify:", getClient: () => null, logger });
  assert.equal(shared, false);
  assert.ok(store instanceof MemoryStore);
  assert.match(logger.calls.info[0].msg, /EN MÉMOIRE.*CONSÉQUENCE/s);
});

test("magasin : Redis présent ⇒ magasin résilient sur le client du processus, préfixe propre, repli mémoire", async () => {
  const constructed = [];
  class FakeRedisStore {
    constructor(opts) {
      constructed.push(opts);
    }
    init() {}
    async increment() {
      throw new Error("redis down");
    }
    async decrement() {}
    async resetKey() {}
  }
  const client = { call: async (...args) => args };
  const { store, shared } = createSharedLimiterStore({
    prefix: "rl:tx-core-recipient-verify:",
    getClient: () => client,
    loadRedisStore: () => FakeRedisStore,
    logger: silentLogger(),
  });

  assert.equal(shared, true);
  assert.equal(constructed.length, 1);
  assert.equal(constructed[0].prefix, "rl:tx-core-recipient-verify:");
  assert.deepEqual(await constructed[0].sendCommand("GET", "k"), ["GET", "k"]);

  store.init({ windowMs: 1000 });
  const r = await store.increment("u:u1");
  assert.equal(r.totalHits, 1, "la panne Redis bascule sur le compteur mémoire, sans lever");
});

test("magasin : préfixe hors convention « rl:<nom>: » refusé", () => {
  for (const prefix of [undefined, "", "tx-core-recipient-verify:", "rl:Recipient Verify:"]) {
    assert.throws(() => createSharedLimiterStore({ prefix, getClient: () => null, logger: silentLogger() }));
  }
});

test("câblage : JWT, identité prouvée, compte vérifié, plafond PUIS contrôleur ; route montée ; préfixe Redis dédié", () => {
  const routes = stripComments(read("routes/payoutRecipientsRoutes.js"));
  // Compte vérifié exigé depuis le 2026-12-13 (`test/recipientNameCheckRules.test.js`).
  assert.match(
    routes,
    /router\.post\("\/verify", protect, requireProvenUser, requireVerifiedAccount, verifyLimiter, controller\.verify\)/
  );
  // Depuis le 2026-12-13, le magasin est PARTAGÉ avec l'initiation (`recipientVerifyQuota.js`).
  assert.match(routes, /const verifyLimiter = recipientVerifyLimiter;/);
  assert.match(stripComments(read("services/payoutRecipients/recipientVerifyQuota.js")), /prefix: "rl:tx-core-recipient-verify:"/);

  const server = stripComments(read("server.js"));
  assert.match(server, /app\.use\("\/api\/v1\/payout-recipients", require\("\.\/routes\/payoutRecipientsRoutes"\)\)/);
});

test("aucun argent ne bouge : ni grand livre, ni transaction, ni modèle dans ce domaine", () => {
  for (const rel of [
    "services/payoutRecipients/recipientNameRules.js",
    "services/payoutRecipients/recipientVerificationService.js",
    "controllers/payoutRecipientsController.js",
    "routes/payoutRecipientsRoutes.js",
    "providers/mobilemoney/accountNameLookup.js",
  ]) {
    const src = stripComments(read(rel));
    assert.doesNotMatch(src, /ledgerService|TxWalletBalance|LedgerEntry|require\([^)]*models\/|shared\/runtime|TransferClaim/, rel);
  }
});
