"use strict";

/**
 * ============================================================================
 * NOM DU TITULAIRE — LES DEUX RÈGLES DU 2026-12-13
 * ============================================================================
 *
 * 1. « Aucun compte pour ce numéro » BLOQUE l'envoi, côté serveur : à
 *    l'initiation d'un TRANSFER vers un mobile money, AVANT toute réserve et
 *    avant le lien, une réponse formelle `NOT_FOUND` de l'opérateur refuse
 *    (422 RECIPIENT_ACCOUNT_NOT_FOUND). Rien d'autre ne refuse : UNSUPPORTED,
 *    UNAVAILABLE, une panne ou une erreur laissent l'envoi continuer par le
 *    lien. Ni le retrait vers soi, ni la carte ne sont concernés.
 *
 * 2. La consultation `POST /api/v1/payout-recipients/verify` est réservée aux
 *    comptes VÉRIFIÉS : même règle et mêmes codes que pour envoyer (428 / 403),
 *    sans toucher au corps de la requête.
 *
 * Logique pure : aucune base, aucun réseau, aucun serveur démarré. Les modèles
 * sont substitués par `runtime.overrideModels`.
 *
 * Chaque test indique la faute qu'il attrape (règle B.5).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const gate = require("../src/services/payoutRecipients/recipientAccountGate");
const { verifyPayoutRecipient } = require("../src/services/payoutRecipients/recipientVerificationService");
const { makeSandboxAdapter } = require("../src/providers/sandbox/sandboxAdapters");
const scenario = require("../src/providers/sandbox/sandboxScenario");
// Seul exécutant du mobile money réel depuis le 2026-12-14.
const MONERAILS = require("../src/providers/mobilemoney/monerailsAdapter");
const errorHandler = require("../src/middleware/errorHandler");
const runtime = require("../src/services/transactions/shared/runtime");
const requireTransactionEligibility = require("../src/middleware/requireTransactionEligibility");

const { requireVerifiedAccount, createTransactionEligibilityGuard } = requireTransactionEligibility;

const SRC = path.join(__dirname, "..", "src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const PHONE = "+2250700495952";
const SENDER_ID = "64b0000000000000000000a1";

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

/** Arguments d'un TRANSFER vers un mobile money, tels que le handler les passe. */
function transferArgs(overrides = {}) {
  return {
    operationType: "TRANSFER",
    isMobileMoneyPayout: true,
    senderUser: { _id: SENDER_ID, mode: "sandbox" },
    provider: "orange",
    phoneE164: PHONE,
    logger: silentLogger(),
    // Plafond partagé (2026-12-13) : testé à part (`recipientVerificationTicket.test.js`) ;
    // ici, quota disponible, pour juger la seule consultation.
    consumeQuota: async () => ({ allowed: true, totalHits: 1 }),
    ...overrides,
  };
}

/* ========================================================================== */
/* 1. « Aucun compte pour ce numéro » bloque l'envoi — et lui seul            */
/* ========================================================================== */

test("NOT_FOUND formel ⇒ 422 RECIPIENT_ACCOUNT_NOT_FOUND, message français fixe, sans le numéro", async () => {
  // B.5 : si le contrôle laisse passer NOT_FOUND (ou lève un autre code), ce test échoue.
  const logger = silentLogger();
  await assert.rejects(
    () =>
      gate.assertRecipientAccountExists(
        transferArgs({ logger, verify: async () => ({ verified: false, reason: "NOT_FOUND" }) })
      ),
    (err) => {
      assert.equal(err.status, 422);
      assert.equal(err.code, "RECIPIENT_ACCOUNT_NOT_FOUND");
      assert.equal(err.expose, true, "le message est destiné à l'utilisateur");
      assert.match(err.message, /^Aucun compte mobile money n'existe pour ce numéro/);
      assert.doesNotMatch(err.message, /0700495952|orange/i);
      return true;
    }
  );

  // Journal : le compte et le code, rien d'autre.
  assert.deepEqual(logger.calls.warn.map((c) => c.meta), [
    { userId: SENDER_ID, code: "RECIPIENT_ACCOUNT_NOT_FOUND" },
  ]);
});

test("réponse HTTP exacte du refus : { success: false, status: 422, message, code }", async () => {
  // B.5 : sans `code` machine dans la réponse, l'app ne pourrait pas reconnaître le refus.
  let caught;
  try {
    await gate.assertRecipientAccountExists(
      transferArgs({ verify: async () => ({ verified: false, reason: "NOT_FOUND" }) })
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "le refus doit lever");

  const res = {
    statusCode: null,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  errorHandler(caught, { originalUrl: "/api/v1/transactions/initiate", method: "POST", user: { id: SENDER_ID } }, res, () => {});

  assert.equal(res.statusCode, 422);
  assert.deepEqual(res.body, {
    success: false,
    status: 422,
    message: gate.RECIPIENT_ACCOUNT_NOT_FOUND_MESSAGE,
    code: "RECIPIENT_ACCOUNT_NOT_FOUND",
  });
});

test("UNSUPPORTED, UNAVAILABLE et « vérifié » ne bloquent PAS : l'envoi continue par le lien", async () => {
  // B.5 : un contrôle qui refuserait tout « non vérifié » (au lieu du seul NOT_FOUND) échoue ici.
  for (const [response, outcome] of [
    [{ verified: false, reason: "UNSUPPORTED" }, "UNSUPPORTED"],
    [{ verified: false, reason: "UNAVAILABLE" }, "UNAVAILABLE"],
    [{ verified: true, holderNameMasked: "AWA K." }, "VERIFIED"],
  ]) {
    const out = await gate.assertRecipientAccountExists(transferArgs({ verify: async () => response }));
    assert.deepEqual(out, { checked: true, outcome });
  }
});

test("une forme inattendue n'est jamais lue comme « introuvable » : seul NOT_FOUND explicite refuse", async () => {
  // B.5 : un test sur `verified !== true` au lieu de `reason === NOT_FOUND` échoue ici.
  for (const response of [undefined, null, {}, { verified: false }, { reason: "NOT_FOUND" }, { verified: "false", reason: "NOT_FOUND" }]) {
    const out = await gate.assertRecipientAccountExists(transferArgs({ verify: async () => response }));
    assert.equal(out.checked, true);
  }
});

test("panne ou erreur de la consultation ⇒ PAS de refus ; journal = compte + code, ni numéro, ni nom, ni message", async () => {
  // B.5 : si le contrôle relève l'erreur, l'envoi serait bloqué par une panne ; s'il journalise
  // le message, le numéro sortirait dans les journaux.
  const cases = [
    [Object.assign(new Error(`opérateur injoignable pour ${PHONE} (Awa Koné)`), { status: 503 }), "HTTP_503"],
    [Object.assign(new Error("Opérateur non pris en charge."), { status: 422, code: "PAYOUT_PROVIDER_NOT_SUPPORTED" }), "PAYOUT_PROVIDER_NOT_SUPPORTED"],
    [Object.assign(new Error("mode"), { code: "MODE_REQUIRED" }), "MODE_REQUIRED"],
    [new Error(`socket hang up ${PHONE}`), "LOOKUP_ERROR"],
    // Code système : journalisé (utile au diagnostic, sans donnée personnelle), jamais renvoyé.
    [Object.assign(new Error(`connect ${PHONE}`), { code: "ECONNRESET" }), "ECONNRESET"],
    [Object.assign(new Error("x"), { code: `+${PHONE}` }), "LOOKUP_ERROR"],
  ];

  for (const [error, code] of cases) {
    const logger = silentLogger();
    const out = await gate.assertRecipientAccountExists(
      transferArgs({
        logger,
        verify: async () => {
          throw error;
        },
      })
    );

    assert.deepEqual(out, { checked: false, outcome: "LOOKUP_ERROR" });
    assert.equal(logger.calls.warn.length, 1);
    assert.equal(logger.calls.warn[0].meta.userId, SENDER_ID);
    assert.equal(logger.calls.warn[0].meta.code, code);
    assert.doesNotMatch(JSON.stringify(logger.calls), /0700495952|Awa|Kon|injoignable|hang up/);
  }
});

test("profil sans mode lisible ⇒ erreur de consultation journalisée, jamais un refus de l'envoi", async () => {
  // B.5 : résoudre le mode HORS du filet d'erreur ferait échouer l'initiation pour une simple consultation.
  const logger = silentLogger();
  let called = 0;
  const out = await gate.assertRecipientAccountExists(
    transferArgs({
      logger,
      senderUser: null,
      verify: async () => {
        called += 1;
        return { verified: false, reason: "NOT_FOUND" };
      },
    })
  );
  assert.deepEqual(out, { checked: false, outcome: "LOOKUP_ERROR" });
  assert.equal(called, 0, "aucune consultation sans mode : jamais « live » par défaut");
  assert.equal(logger.calls.warn[0].meta.code, "MODE_REQUIRED");
});

test("périmètre : TRANSFER vers un mobile money seulement — ni retrait vers soi, ni carte : aucune consultation", async () => {
  // B.5 : un contrôle appliqué au retrait (numéro du compte) ou à la carte (jamais vérifiable) échoue ici.
  let called = 0;
  const verify = async () => {
    called += 1;
    return { verified: false, reason: "NOT_FOUND" };
  };

  for (const overrides of [
    { operationType: "WITHDRAW" },
    { operationType: "TRANSFER", isMobileMoneyPayout: false },
    { operationType: "WITHDRAW", isMobileMoneyPayout: false },
    { operationType: undefined },
    { operationType: "DEPOSIT" },
    { isMobileMoneyPayout: "true" },
  ]) {
    const out = await gate.assertRecipientAccountExists(transferArgs({ ...overrides, verify }));
    assert.deepEqual(out, { checked: false, outcome: "NOT_APPLICABLE" });
  }
  assert.equal(called, 0);

  assert.equal(gate.isRecipientAccountCheckRequired({ operationType: "transfer", isMobileMoneyPayout: true }), true);
  assert.equal(gate.isRecipientAccountCheckRequired({ operationType: "WITHDRAW", isMobileMoneyPayout: true }), false);
  assert.equal(gate.isRecipientAccountCheckRequired({ operationType: "TRANSFER", isMobileMoneyPayout: false }), false);
});

test("même service que la route : mode RELU sur le profil, opérateur du versement, numéro du lien", async () => {
  // B.5 : un mode pris ailleurs que dans le profil (ou « live » par défaut) ferait interroger
  // le vrai opérateur pour un compte de simulation.
  const seen = [];
  for (const [senderUser, mode] of [
    [{ _id: SENDER_ID, mode: "sandbox" }, "sandbox"],
    [{ _id: SENDER_ID, mode: "live" }, "live"],
    // Profil hérité sans `mode` : le drapeau de simulation fait foi (`resolveUserMode`).
    [{ _id: SENDER_ID, isSandbox: true }, "sandbox"],
  ]) {
    await gate.assertRecipientAccountExists(
      transferArgs({
        senderUser,
        verify: async (args) => {
          seen.push(args);
          return { verified: false, reason: "UNSUPPORTED" };
        },
      })
    );
    const last = seen[seen.length - 1];
    assert.deepEqual(last.user, { _id: SENDER_ID, mode });
    assert.deepEqual(last.body, { rail: "mobilemoney", provider: "orange", phone: PHONE });
    assert.equal(last.context, "initiate");
  }

  // Par défaut, c'est bien `verifyPayoutRecipient` qui est appelé (aucune seconde implémentation).
  const src = stripComments(read("services/payoutRecipients/recipientAccountGate.js"));
  assert.match(src, /require\("\.\/recipientVerificationService"\)\.verifyPayoutRecipient\(args\)/);
  assert.doesNotMatch(src, /lookupAccountName|providerSelector/);
});

test("le service journalise l'origine « initiate » sans rien d'autre de nouveau (B.4)", async () => {
  // B.5 : si le contexte remplaçait le code de résultat, ou si le numéro y passait, ce test échoue.
  const logger = silentLogger();
  await verifyPayoutRecipient({
    user: { _id: "u1", mode: "sandbox" },
    body: { rail: "mobilemoney", provider: "orange", phone: PHONE },
    lookup: async () => ({ supported: true, outcome: "NOT_FOUND" }),
    logger,
    context: "initiate",
  });
  assert.deepEqual(logger.calls.info.map((c) => c.meta), [{ userId: "u1", outcome: "NOT_FOUND", context: "initiate" }]);
});

/* ========================================================================== */
/* 2. Simulation : invalid_destination LU sans être consommé ⇒ refusé         */
/* ========================================================================== */

/**
 * La chaîne réelle de la simulation, sans base : le service de la route, puis
 * l'adaptateur de simulation de l'opérateur, dont seul le magasin de scénarios
 * est remplacé. C'est ce qu'exécute `providerSelector.lookupAccountName` pour
 * un compte de simulation.
 */
function sandboxChain(scenarioValue) {
  const store = { scenario: scenarioValue, peeked: 0, taken: 0, scheduled: [] };
  const adapter = makeSandboxAdapter({
    rail: "mobilemoney",
    realAdapter: MONERAILS,
    deps: {
      peekScenario: async () => {
        store.peeked += 1;
        return store.scenario;
      },
      loadScenario: async () => {
        store.taken += 1;
        const current = store.scenario;
        if (current?.applyTo === "next") store.scenario = scenario.DEFAULT_SCENARIO;
        return current;
      },
      scheduleProviderEvent: async ({ plan, providerReference }) => {
        store.scheduled.push(plan);
        return { providerReference, requiresAction: false };
      },
    },
  });

  const verify = (args) =>
    verifyPayoutRecipient({
      ...args,
      lookup: ({ phoneE164, userId, mode }) => adapter.lookupAccountName({ phoneE164, userId, mode }),
    });

  return { store, adapter, verify };
}

test("simulation : scénario invalid_destination ⇒ NOT_FOUND ⇒ initiation refusée, scénario NON consommé", async () => {
  // B.5 : si l'adaptateur consommait le scénario (takeScenario), ou si NOT_FOUND ne refusait pas,
  // ce test échoue.
  const { store, verify } = sandboxChain({ outcome: "invalid_destination", confirmationDelaySeconds: 3, applyTo: "next" });

  await assert.rejects(() => gate.assertRecipientAccountExists(transferArgs({ verify })), {
    status: 422,
    code: "RECIPIENT_ACCOUNT_NOT_FOUND",
  });
  assert.equal(store.peeked, 1);
  assert.equal(store.taken, 0, "la consultation ne consomme jamais le scénario");
  assert.equal(store.scheduled.length, 0, "aucun ordre ne part");
});

test("simulation : le scénario reste destiné au versement suivant, qui le consomme comme avant", async () => {
  // Comportement existant du versement (`planProviderOutcome`), INCHANGÉ : le scénario `next`
  // non consommé par le refus est consommé par la prochaine opération prestataire (retrait, carte).
  const { store, adapter, verify } = sandboxChain({ outcome: "invalid_destination", confirmationDelaySeconds: 2, applyTo: "next" });

  await assert.rejects(() => gate.assertRecipientAccountExists(transferArgs({ verify })), { code: "RECIPIENT_ACCOUNT_NOT_FOUND" });

  await adapter.payout({ tx: { _id: "tx1", mode: "sandbox", userId: SENDER_ID } });
  assert.equal(store.taken, 1);
  assert.equal(store.scheduled[0].settle, "failure");
  assert.equal(store.scheduled[0].failureCode, scenario.FAILURE_CODES.INVALID_DESTINATION);
  assert.deepEqual(store.scenario, scenario.DEFAULT_SCENARIO, "consommé par le versement, pas avant");
});

test("simulation : timeout ⇒ indisponible ⇒ l'envoi continue ; succès ⇒ nom fictif ⇒ l'envoi continue", async () => {
  // B.5 : un « indisponible » traité comme « introuvable » bloquerait la démonstration du lien.
  for (const [value, outcome] of [
    [{ outcome: "timeout", confirmationDelaySeconds: 3, applyTo: "next" }, "UNAVAILABLE"],
    [scenario.DEFAULT_SCENARIO, "VERIFIED"],
    [{ outcome: "failure", confirmationDelaySeconds: 3, applyTo: "all" }, "VERIFIED"],
  ]) {
    const { store, verify } = sandboxChain(value);
    const out = await gate.assertRecipientAccountExists(transferArgs({ verify }));
    assert.deepEqual(out, { checked: true, outcome });
    assert.equal(store.taken, 0);
  }
});

/* ========================================================================== */
/* 3. Câblage dans l'initiation — avant le prix, la réserve et le lien        */
/* ========================================================================== */

test("initiation : contrôle ATTENDU, dans le bloc du transfert, avant le prix, la réserve et le lien", () => {
  // B.5 : un appel sans `await` (promesse ignorée), déplacé après la réserve, ou sorti du bloc
  // `questionExigee`, fait échouer ce test.
  const s = stripComments(read("services/transactions/handlers/initiateExternalTransactions.js"));
  const fn = s.slice(s.indexOf("async function initiateOutboundExternal("), s.indexOf("async function initiateInboundExternal("));

  const call = fn.indexOf("await assertRecipientAccountExists({");
  assert.ok(call > -1, "le contrôle est attendu");
  assert.equal(fn.split("assertRecipientAccountExists(").length - 1, 1, "un seul appel");

  // Depuis le 2026-12-16 : `if (questionExigee && !isInteracTransfer)` (Interac authentifie
  // lui-même le bénéficiaire) — le contrôle doit toujours vivre DANS ce bloc.
  const block = fn.indexOf("if (questionExigee && !isInteracTransfer) {");
  const phone = fn.indexOf('code: "RECIPIENT_PHONE_REQUIRED"');
  const link = fn.indexOf('code: "CLAIM_LINK_UNCONFIGURED"');
  const blockEnd = fn.indexOf("let claimToken = null;");
  for (const [label, marker] of [
    ["prix", "await buildPricingContext({"],
    ["transaction Mongo", "await runInTransaction(session"],
    ["création", "await Transaction.create("],
    ["réserve", "await reserveSenderFunds({"],
    ["lien", "claimToken = await claimService.createClaim({"],
  ]) {
    const at = fn.indexOf(marker);
    assert.ok(at > -1, `${label} introuvable`);
    assert.ok(call < at, `le contrôle précède : ${label}`);
  }
  assert.ok(block > -1 && block < call && call < blockEnd, "dans le bloc du transfert vers un tiers");
  assert.ok(phone < call && link < call, "après les refus sans numéro ni lien (aucune consultation inutile)");

  const args = fn.slice(call, fn.indexOf("});", call));
  assert.match(args, /operationType: operationType,/);
  assert.match(args, /isMobileMoneyPayout: flow === OUTBOUND_EXTERNAL_FLOWS\.PAYNOVAL_TO_MOBILEMONEY_PAYOUT,/);
  assert.match(args, /senderUser,/);
  assert.match(args, /provider,/);
  assert.match(args, /phoneE164: claimPhoneE164,/);

  // L'opérateur consulté est celui que le versement appellera (`tx.provider`).
  assert.match(fn, /const provider = resolveProviderForFlow\(flow, body\);/);
  assert.ok(fn.indexOf("const provider = resolveProviderForFlow(flow, body);") < call);
});

test("aucun argent dans le contrôle : ni grand livre, ni modèle, ni runtime, ni lien de réclamation", () => {
  const src = stripComments(read("services/payoutRecipients/recipientAccountGate.js"));
  assert.doesNotMatch(src, /ledgerService|TxWalletBalance|LedgerEntry|require\([^)]*models\/|shared\/runtime|TransferClaim|claimService/);
});

/* ========================================================================== */
/* 4. Consultation réservée aux comptes vérifiés — règle d'envoi, corps intact */
/* ========================================================================== */

const VERIFIED_USER = Object.freeze({
  _id: SENDER_ID,
  email: "awa@example.test",
  phone: "+2250700000001",
  fullName: "Awa Koné",
  mode: "sandbox",
  emailVerified: true,
  phoneVerified: true,
  kycStatus: "approved",
  accountStatus: "active",
});

function fakeUserModel(doc) {
  const calls = { findById: [], findOne: [] };
  const chain = (value) => ({
    select() {
      return this;
    },
    lean: async () => (value ? { ...value } : null),
  });
  return {
    calls,
    findById(id) {
      calls.findById.push(String(id));
      return chain(doc && String(doc._id) === String(id) ? doc : null);
    },
    findOne(filter) {
      calls.findOne.push(filter);
      return chain(null);
    },
  };
}

function jsonRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}

async function runGuard(guard, { user, req }) {
  const User = fakeUserModel(user);
  runtime.overrideModels({ User });
  try {
    const res = jsonRes();
    let nextCalled = false;
    await guard(req, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled, User };
  } finally {
    runtime.restoreModels();
  }
}

function verifyReq() {
  return {
    method: "POST",
    originalUrl: "/api/v1/payout-recipients/verify",
    user: { _id: SENDER_ID, id: SENDER_ID, email: VERIFIED_USER.email, mode: "sandbox" },
    auth: { assertedIdentity: false },
    body: { rail: "mobilemoney", provider: "orange", phone: PHONE },
  };
}

test("compte vérifié ⇒ la consultation passe, et le corps de la requête reste INTACT", async () => {
  // B.5 : si la variante recopiait les métadonnées d'éligibilité (comme /initiate), le corps changerait.
  const req = verifyReq();
  const before = JSON.parse(JSON.stringify(req.body));
  const { nextCalled, res } = await runGuard(requireVerifiedAccount, { user: VERIFIED_USER, req });

  assert.equal(nextCalled, true);
  assert.equal(res.body, null, "aucune réponse envoyée");
  assert.deepEqual(req.body, before);
  assert.deepEqual(Object.keys(req.body), ["rail", "provider", "phone"]);
  assert.equal(req.user.mode, "sandbox", "profil frais relu, mode compris");
});

test("compte NON vérifié ⇒ mêmes codes que pour envoyer : 428 KYC / e-mail / téléphone, 403 bloqué ou en attente", async () => {
  // B.5 : retirer le garde de la route, ou lui donner d'autres codes que l'éligibilité, échoue ici.
  const cases = [
    [{ kycStatus: "pending" }, 428, "KYC_REQUIRED"],
    [{ emailVerified: false }, 428, "EMAIL_NOT_VERIFIED"],
    [{ phoneVerified: false }, 428, "PHONE_NOT_VERIFIED"],
    [{ isBlocked: true }, 403, "ACCOUNT_BLOCKED"],
    [{ accountStatus: "suspended" }, 403, "ACCOUNT_BLOCKED"],
    [{ frozenUntil: new Date(Date.now() + 3600_000) }, 403, "ACCOUNT_BLOCKED"],
    [{ accountStatus: "pending" }, 403, "ACCOUNT_PENDING"],
    [{ isSystem: true }, 403, "SYSTEM_ACCOUNT_NOT_ALLOWED"],
  ];

  for (const [patch, status, code] of cases) {
    const req = verifyReq();
    const before = JSON.parse(JSON.stringify(req.body));
    const { nextCalled, res } = await runGuard(requireVerifiedAccount, { user: { ...VERIFIED_USER, ...patch }, req });

    assert.equal(nextCalled, false, `${code} : la consultation n'a pas lieu`);
    assert.equal(res.statusCode, status, code);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, code);
    assert.equal(res.body.requiresVerification, true);
    assert.ok(Array.isArray(res.body.details) && res.body.details[0].code === code);
    assert.deepEqual(req.body, before, "même refusé, le corps reste intact");
  }
});

test("même règle, même réponse que le garde de /initiate — seule différence : le corps n'est pas annoté", async () => {
  // B.5 : une seconde règle divergente (autre ordre, autre code, autre forme) échoue ici.
  for (const patch of [{ kycStatus: "rejected" }, { phoneVerified: false, emailVerified: false }, { isBlocked: true }]) {
    const a = await runGuard(requireVerifiedAccount, { user: { ...VERIFIED_USER, ...patch }, req: verifyReq() });
    const b = await runGuard(requireTransactionEligibility, { user: { ...VERIFIED_USER, ...patch }, req: verifyReq() });
    assert.equal(a.res.statusCode, b.res.statusCode);
    assert.deepEqual(a.res.body, b.res.body);
  }

  // Non-régression de /initiate et /confirm : le garde historique annote toujours le corps.
  const req = verifyReq();
  const { nextCalled } = await runGuard(requireTransactionEligibility, { user: VERIFIED_USER, req });
  assert.equal(nextCalled, true);
  assert.equal(req.body.metadata.transactionEligibility.source, "tx-core");
  assert.equal(req.body.meta.transactionEligibility.requester.kycVerified, true);

  // La fabrique, sans option, rend le comportement historique.
  const req2 = verifyReq();
  await runGuard(createTransactionEligibilityGuard(), { user: VERIFIED_USER, req: req2 });
  assert.ok(req2.body.metadata?.transactionEligibility);
});

test("l'identité n'est JAMAIS lue dans le corps : sans utilisateur posé par protect ⇒ 401, aucune lecture", async () => {
  // B.5 : si la variante retombait sur `body.userId` / `body.senderEmail`, elle chargerait le profil
  // d'un autre compte — ce test échoue.
  const req = {
    method: "POST",
    originalUrl: "/api/v1/payout-recipients/verify",
    user: { _id: null, id: null, role: "gateway" },
    auth: { internal: true },
    body: { rail: "mobilemoney", provider: "orange", phone: PHONE, userId: SENDER_ID, senderEmail: VERIFIED_USER.email },
  };
  const { nextCalled, res, User } = await runGuard(requireVerifiedAccount, { user: VERIFIED_USER, req });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "USER_NOT_AUTHENTICATED");
  assert.deepEqual(User.calls.findById, []);
  assert.deepEqual(User.calls.findOne, []);
});

test("câblage : JWT → identité prouvée → compte vérifié → plafond → contrôleur", () => {
  // B.5 : retirer `requireVerifiedAccount` de la route, ou le placer après le plafond ou le
  // contrôleur, fait échouer ce test.
  const routes = stripComments(read("routes/payoutRecipientsRoutes.js"));
  assert.match(
    routes,
    /router\.post\("\/verify", protect, requireProvenUser, requireVerifiedAccount, verifyLimiter, controller\.verify\)/
  );
  assert.match(routes, /const \{ requireVerifiedAccount \} = require\("\.\.\/middleware\/requireTransactionEligibility"\)/);
});
