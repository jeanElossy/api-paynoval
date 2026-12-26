"use strict";

/**
 * ============================================================================
 * ADAPTATEUR MOBILE MONEY — MONERAILS (agrégateur, 22 marchés africains)
 * ============================================================================
 *
 * UN adaptateur pour TOUS les opérateurs : l'opérateur choisi par le client
 * (Orange, MTN, Moov, Wave) devient un champ de l'ordre, plus un aiguillage.
 * Décision de l'utilisateur du 2026-12-14 : Monerails est l'UNIQUE exécutant du
 * mobile money réel — PayNoval n'a aucun contrat direct avec un opérateur, et
 * les anciens adaptateurs par opérateur ont été supprimés. La simulation
 * emprunte le nom et les statuts de cet adaptateur (`providers/providerSelector.js`).
 *
 * Même contrat que les autres adaptateurs mobile money :
 *   provider, payout, collect, parseWebhook, mapStatus, lookupAccountName
 * plus trois capacités propres à Monerails, utilisées par le rattrapage et par
 * la validation d'un dépôt par code : retrieve, authorizeCollection,
 * resendCollectionOtp.
 *
 * ── Les trois issues d'un ordre ─────────────────────────────────────────────
 *   1. accepté   → `ok: true`, référence Monerails, statut ;
 *   2. refusé    → `ok: false` : Monerails n'a RIEN créé (refus 4xx, ou donnée
 *                  invalide détectée avant l'envoi). Le moteur peut rendre les
 *                  fonds (`submitExternalExecution`) ;
 *   3. incertain → `ok: true, uncertain: true`, SANS référence : délai dépassé,
 *                  coupure, 5xx. Les fonds restent réservés ; le rattrapage
 *                  relit l'ordre par sa référence PayNoval (`client_reference`).
 *                  Jamais « échoué » : l'ordre a pu partir.
 *   + versement refusé pour solde Monerails insuffisant (402) → mis en ATTENTE
 *     de liquidité (`liquidityHold`), fonds réservés, nouvel essai par le
 *     rattrapage (décision du 2026-12-14 : 24 h, puis remboursement).
 *
 * ── Les rappels ─────────────────────────────────────────────────────────────
 * Un rappel n'est jamais cru sur parole : signature vérifiée (HMAC, temps
 * constant, ±300 s), monde vérifié (`livemode`), puis l'objet est RELU chez
 * Monerails et c'est cette lecture qui fait foi — statut, montant, devise,
 * référence. Un secret de rappel volé ne suffit donc pas à créditer un compte
 * (pratique recommandée par Stripe pour ses propres événements).
 *
 * Rien de personnel ne ressort d'ici vers les journaux ou le registre des
 * rappels : ni numéro, ni nom (règle B.4) — seulement des champs nommés.
 */

const createError = require("http-errors");
const {
  MonerailsRuleError,
  OUTCOMES,
  COLLECTION_CURRENCIES,
  PAYOUT_CURRENCIES,
  toMinorUnits,
  fromMinorUnits,
  normalizeCountry,
  toMonerailsPhone,
  phoneForOrder,
  toMonerailsOperator,
  requirePartyName,
  toClientReference,
  idempotencyKeyFor,
  mapStatus,
  verifyWebhookSignature,
  sanitizeCollectionNextAction,
  refusedRedirectHost,
  requireOtp,
} = require("../monerails/monerailsRules");
const {
  PROVIDER,
  resolveMonerailsConfig,
  getMonerailsClient,
} = require("../monerails/monerailsClient");

const operatorLimits = require("../monerails/operatorLimits");

/** Liste des opérateurs : relue au bout de 10 min (leur propre cache), gardée 1 h si la relecture échoue. */
const OPERATORS_FRESH_MS = 10 * 60 * 1000;
const OPERATORS_STALE_MS = 60 * 60 * 1000;
/**
 * Un client n'attend pas la liste plus de 3 s ; la lecture, elle, CONTINUE et sert
 * au suivant (2026-12-26 : coupée à 3 s, elle n'aboutissait jamais chez un
 * prestataire lent, et les montants restaient inconnus).
 */
const OPERATORS_MAX_WAIT_MS = 3000;
/** Après un échec, aucun nouvel appel pendant 1 min. */
const OPERATORS_RETRY_MS = 60 * 1000;

/** Événements qui portent un règlement ; les autres sont acquittés sans effet. */
const SETTLEMENT_EVENTS = Object.freeze(
  new Set([
    "collection.succeeded",
    "collection.failed",
    "collection.expired",
    "payout.succeeded",
    "payout.failed",
  ])
);

function defaultDeps() {
  return {
    getConfig: () => resolveMonerailsConfig(process.env),
    getClient: () => getMonerailsClient({ env: process.env }),
    now: () => Date.now(),
    operatorsWaitMs: OPERATORS_MAX_WAIT_MS,
    logger: safeLogger(),
  };
}

/** Attend `promise`, mais pas plus de `ms` ; elle continue ensuite seule. */
async function waitAtMost(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise, limit]);
  clearTimeout(timer);
}

function safeLogger() {
  try {
    return require("../../logger");
  } catch (_e) {
    return console;
  }
}

/** Champs NOMMÉS d'une collection ou d'un versement — ni numéro, ni nom. */
function pickObjectFields(kind, data = {}) {
  return {
    object: kind,
    id: typeof data.id === "string" ? data.id : null,
    status: typeof data.status === "string" ? data.status : null,
    amount: Number.isSafeInteger(data.amount) ? data.amount : null,
    currency: typeof data.currency === "string" ? data.currency : null,
    fee: Number.isSafeInteger(data.fee) ? data.fee : null,
    net: Number.isSafeInteger(data.net) ? data.net : null,
    clientReference: typeof data.client_reference === "string" ? data.client_reference : null,
    operator: typeof data.operator === "string" ? data.operator : data.recipient?.operator || null,
    failureCode: typeof data.failure_code === "string" ? data.failure_code : null,
    livemode: typeof data.livemode === "boolean" ? data.livemode : null,
  };
}

/**
 * CE QUE VOIT L'UTILISATEUR — JAMAIS « MONERAILS » (2026-12-14).
 *
 * L'utilisateur choisit et voit son OPÉRATEUR (Orange Money, MTN, Moov, Wave) ;
 * l'agrégateur est un intermédiaire technique. `errorCode` et `errorMessage`
 * peuvent atteindre l'app (`Transaction.failureReason`) ou la page de paiement
 * d'une cagnotte : ils sont donc NEUTRES. Le code précis de Monerails reste
 * dans `raw.providerCode`, conservé pour le back-office et le support.
 *
 *   règle locale  `MONERAILS_PHONE_INVALID`  → `PHONE_INVALID`
 *   refus distant `phone_invalid`            → `PHONE_INVALID`
 *   refus distant `operator_unavailable`     → `OPERATOR_UNAVAILABLE`
 *   tout autre refus distant                 → `OPERATOR_REFUSED`
 */
const REMOTE_PUBLIC_CODES = Object.freeze({
  phone_invalid: "PHONE_INVALID",
  operator_unavailable: "OPERATOR_UNAVAILABLE",
  operator_not_supported: "OPERATOR_UNSUPPORTED",
  operator_unsupported: "OPERATOR_UNSUPPORTED",
  country_unsupported: "COUNTRY_UNSUPPORTED",
  amount_too_small: "AMOUNT_TOO_SMALL",
  amount_too_large: "AMOUNT_TOO_LARGE",
  /**
   * 402 `recipient_invalid` (documentation des versements, relue le
   * 2026-12-15) : « le réseau de paiement a refusé le destinataire ». Refus
   * DÉFINITIF — fonds rendus —, à ne pas confondre avec le 402
   * `balance_insufficient` (attente de liquidité, `classifyResponse`).
   */
  recipient_invalid: "RECIPIENT_INVALID",
});

function publicRuleCode(code) {
  return String(code || "").replace(/^MONERAILS_/, "") || "OPERATOR_REFUSED";
}

function publicRemoteCode(code) {
  return REMOTE_PUBLIC_CODES[String(code || "").toLowerCase()] || "OPERATOR_REFUSED";
}

function failResult({ errorCode, errorMessage, raw = {} }) {
  return {
    ok: false,
    provider: PROVIDER,
    providerReference: null,
    externalStatus: "REFUSED",
    status: "failed",
    errorCode,
    errorMessage,
    raw,
  };
}

function metadataFor(input = {}) {
  const id = String(input.metadata?.txCoreTransactionId || "").trim();
  return id ? { tx_core_id: id.slice(0, 64) } : undefined;
}

function createMonerailsAdapter(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  function logRefusal(kind, reference, result) {
    deps.logger?.warn?.("[monerails] ordre non accepté", {
      kind,
      reference,
      outcome: result.outcome,
      httpStatus: result.status,
      providerCode: result.error?.code || null,
      param: result.error?.param || null,
      requestId: result.error?.requestId || null,
    });
  }

  /** Consigne au payeur ; une page refusée se dit au journal, avec son site et sa conséquence. */
  function payerNextAction(raw, cfg, reference) {
    const options = { redirectHosts: cfg.redirectHosts, trustReceivedPage: cfg.trustReceivedPage === true };
    const action = sanitizeCollectionNextAction(raw, options);
    const site = refusedRedirectHost(raw, options);
    if (site && options.trustReceivedPage) {
      deps.logger?.error?.(
        "[monerails] page de l'opérateur REFUSÉE (adresse non https ou illisible) — CONSÉQUENCE : le client ne peut pas valider, " +
          "le dépôt reste en attente. À signaler à Monerails",
        { reference, site }
      );
    } else if (site) {
      deps.logger?.warn?.(
        "[monerails] MODE TEST : page de l'opérateur non ouverte — le simulateur valide le dépôt seul. " +
          "Ne l'ajouter à MONERAILS_REDIRECT_HOSTS que si ce site existe vraiment",
        { reference, site }
      );
    } else if (action?.type === "mobile_money_redirect") {
      const opened = new URL(action.url).hostname;
      if (!cfg.redirectHosts.includes(opened)) {
        deps.logger?.info?.("[monerails] page de l'opérateur suivie sur un site nouveau", { reference, site: opened });
      }
    }
    return action;
  }

  /** Réponse de création → résultat d'adaptateur. */
  function toOrderResult(kind, reference, result, cfg) {
    if (result.outcome === OUTCOMES.OK) {
      const data = result.data || {};

      if (typeof data.id !== "string" || !data.id) {
        // Un 2xx sans identifiant ne prouve rien : incertain, la relecture tranchera.
        return uncertainResult(kind, reference, { code: "MISSING_ID" });
      }

      return {
        ok: true,
        provider: PROVIDER,
        providerReference: data.id,
        externalStatus: String(data.status || "pending"),
        status: mapStatus(data.status),
        replayed: result.replayed === true,
        nextAction:
          kind === "collection"
            ? payerNextAction(data.next_action, cfg, reference)
            : null,
        message: kind === "collection" ? "Encaissement créé" : "Versement créé",
        raw: pickObjectFields(kind, data),
      };
    }

    logRefusal(kind, reference, result);

    if (result.outcome === OUTCOMES.UNCERTAIN) {
      return uncertainResult(kind, reference, result.error);
    }

    if (result.outcome === OUTCOMES.INSUFFICIENT_LIQUIDITY && kind === "payout") {
      return {
        ok: true,
        provider: PROVIDER,
        providerReference: null,
        externalStatus: "AWAITING_LIQUIDITY",
        status: "processing",
        liquidityHold: true,
        message: "Versement en attente de liquidité",
        raw: { object: kind, requestId: result.error?.requestId || null },
      };
    }

    return failResult({
      errorCode: publicRemoteCode(result.error?.code),
      errorMessage: "Ordre refusé par l'opérateur.",
      raw: {
        object: kind,
        providerCode: result.error?.code || null,
        httpStatus: result.status,
        requestId: result.error?.requestId || null,
        param: result.error?.param || null,
      },
    });
  }

  function uncertainResult(kind, reference, error) {
    return {
      ok: true,
      provider: PROVIDER,
      providerReference: null,
      externalStatus: "SUBMISSION_UNCERTAIN",
      status: "processing",
      uncertain: true,
      message: "Issue inconnue : relecture programmée",
      raw: { object: kind, reference, code: error?.code || null, requestId: error?.requestId || null },
    };
  }

  /**
   * Validation AVANT tout envoi. Une règle violée rend un refus (`ok: false`) :
   * rien n'est parti, les fonds peuvent être rendus. Une erreur d'une autre
   * nature (bogue) remonte telle quelle.
   */
  function prepare(build) {
    try {
      return { ok: true, value: build() };
    } catch (err) {
      if (err instanceof MonerailsRuleError) {
        return {
          ok: false,
          result: failResult({
            errorCode: publicRuleCode(err.code),
            errorMessage: err.message,
            raw: { providerCode: err.code },
          }),
        };
      }
      throw err;
    }
  }

  /** Numéro de l'ordre : le vrai, ou en mode test celui de Monerails — jamais en silence. */
  function orderPhone(reference, phone, country, cfg) {
    const sent = phoneForOrder(phone, country, cfg);
    if (sent !== phone) {
      deps.logger?.info?.("[monerails] MODE TEST : numéro de test envoyé à la place du vrai", {
        reference,
        country,
        result: cfg.testPhoneResult,
      });
    }
    return sent;
  }

  async function collect(input = {}) {
    const prepared = prepare(() => {
      const reference = toClientReference(input.txReference || input.reference);
      const currency = String(input.currency || "").trim().toUpperCase();
      const country = normalizeCountry(input.country);
      const metadata = metadataFor(input);

      return {
        reference,
        key: idempotencyKeyFor("collection", reference, input.attempt || 1),
        body: {
          amount: toMinorUnits(input.amount, currency, { allowed: COLLECTION_CURRENCIES }),
          currency,
          phone: toMonerailsPhone(input.sender?.phone || input.phone, country),
          operator: toMonerailsOperator(input.operator),
          country,
          customer: {
            name: requirePartyName(
              input.sender?.name || input.customerName,
              "MONERAILS_PAYER_NAME_REQUIRED"
            ),
          },
          description: "PayNoval",
          client_reference: reference,
          ...(metadata ? { metadata } : {}),
        },
      };
    });

    if (!prepared.ok) return prepared.result;

    // Sans clé valide : `ProviderConfigError` (503) REMONTE — la transaction
    // reste où elle était, rien n'est ni envoyé ni rendu.
    const { client, cfg } = deps.getClient();
    const { reference, key, body } = prepared.value;
    const phone = orderPhone(reference, body.phone, body.country, cfg);
    const result = await client.createCollection({ ...body, phone }, key);
    return toOrderResult("collection", reference, result, cfg);
  }

  async function payout(input = {}) {
    const prepared = prepare(() => {
      const reference = toClientReference(input.txReference || input.reference);
      const currency = String(input.currency || "").trim().toUpperCase();
      const country = normalizeCountry(input.country);
      const metadata = metadataFor(input);

      return {
        reference,
        key: idempotencyKeyFor("payout", reference, input.attempt || 1),
        body: {
          // Montant REÇU par le bénéficiaire ; les frais Monerails sont débités
          // en plus, sur le solde PayNoval.
          amount: toMinorUnits(input.amount, currency, { allowed: PAYOUT_CURRENCIES }),
          currency,
          recipient: {
            type: "mobile_money",
            name: requirePartyName(
              input.recipient?.name || input.recipientName,
              "MONERAILS_RECIPIENT_NAME_REQUIRED"
            ),
            phone: toMonerailsPhone(input.recipient?.phone || input.phone, country),
            operator: toMonerailsOperator(input.operator),
            country,
          },
          description: "PayNoval",
          client_reference: reference,
          ...(metadata ? { metadata } : {}),
        },
      };
    });

    if (!prepared.ok) return prepared.result;

    const { client, cfg } = deps.getClient();
    const { reference, key, body } = prepared.value;
    const phone = orderPhone(reference, body.recipient.phone, body.recipient.country, cfg);
    const result = await client.createPayout({ ...body, recipient: { ...body.recipient, phone } }, key);
    return toOrderResult("payout", reference, result, cfg);
  }

  function normalizeObject(kind, data) {
    return {
      id: data.id,
      status: String(data.status || ""),
      canonicalStatus: mapStatus(data.status),
      amount: fromMinorUnits(data.amount, data.currency),
      currency: data.currency,
      fee: Number.isSafeInteger(data.fee) ? fromMinorUnits(data.fee, data.currency) : null,
      clientReference: data.client_reference || null,
      failureCode: data.failure_code || null,
      fields: pickObjectFields(kind, data),
    };
  }

  /**
   * Relecture d'un ordre — par son identifiant Monerails, sinon par sa
   * référence PayNoval. Rend :
   *   { outcome: "ok", found: true, object }        un objet, et un seul ;
   *   { outcome: "ok", found: false }               aucun objet : rien n'est parti ;
   *   { outcome: "ok", found: true, multiple: true, objects }  ANOMALIE — plusieurs
   *        objets pour une référence (risque de double versement), à signaler ;
   *   { outcome: "uncertain" | "refused", code }    lecture impossible.
   */
  async function retrieve({ kind, providerReference, reference }) {
    if (!["collection", "payout"].includes(kind)) {
      throw createError(500, `Relecture Monerails : type inconnu ${kind}`);
    }

    const { client } = deps.getClient();

    if (providerReference) {
      const result =
        kind === "collection"
          ? await client.retrieveCollection(providerReference)
          : await client.retrievePayout(providerReference);

      if (result.outcome !== OUTCOMES.OK) {
        return { outcome: result.outcome, code: result.error?.code || null, httpStatus: result.status };
      }

      return { outcome: OUTCOMES.OK, found: true, object: normalizeObject(kind, result.data) };
    }

    const ref = toClientReference(reference);
    const result =
      kind === "collection"
        ? await client.listCollectionsByReference(ref)
        : await client.listPayoutsByReference(ref);

    if (result.outcome !== OUTCOMES.OK) {
      return { outcome: result.outcome, code: result.error?.code || null, httpStatus: result.status };
    }

    const items = (Array.isArray(result.data?.data) ? result.data.data : []).filter(
      (item) => item && item.client_reference === ref
    );

    if (items.length === 0) return { outcome: OUTCOMES.OK, found: false };

    if (items.length > 1) {
      return {
        outcome: OUTCOMES.OK,
        found: true,
        multiple: true,
        objects: items.map((item) => normalizeObject(kind, item)),
      };
    }

    return { outcome: OUTCOMES.OK, found: true, object: normalizeObject(kind, items[0]) };
  }

  /**
   * Code saisi par le payeur pour valider un dépôt (`next_action.type = otp`).
   * Aucun argent ne bouge ici : le dépôt n'est crédité qu'au rappel relu.
   */
  async function authorizeCollection({ providerReference, otp }) {
    let code;
    try {
      code = requireOtp(otp);
    } catch (err) {
      if (!(err instanceof MonerailsRuleError)) throw err;
      // Code public neutre (`OTP_INVALID`) : voir `publicRuleCode`.
      throw createError(422, "Code de validation invalide : 4 à 8 chiffres.", {
        code: publicRuleCode(err.code),
      });
    }
    const { client, cfg } = deps.getClient();
    const result = await client.authorizeCollection(providerReference, code);

    if (result.outcome === OUTCOMES.OK) {
      return {
        outcome: OUTCOMES.OK,
        status: mapStatus(result.data?.status),
        externalStatus: String(result.data?.status || ""),
        nextAction: payerNextAction(result.data?.next_action, cfg, result.data?.client_reference || null),
      };
    }

    return {
      outcome: result.outcome,
      code: String(result.error?.code || "").toLowerCase() || null,
      httpStatus: result.status,
    };
  }

  async function resendCollectionOtp({ providerReference }) {
    const { client } = deps.getClient();
    const result = await client.resendCollectionOtp(providerReference);
    return {
      outcome: result.outcome,
      code: result.outcome === OUTCOMES.OK ? null : result.error?.code || null,
    };
  }

  /* ------------------------------------------------------------------------ */
  /* Rappels                                                                  */
  /* ------------------------------------------------------------------------ */

  function rawBodyOf(req) {
    if (req.rawBody !== undefined && req.rawBody !== null) return req.rawBody;
    return null;
  }

  async function parseWebhook(req = {}) {
    const cfg = deps.getConfig();
    const headers = req.headers || {};
    const rawBody = rawBodyOf(req);

    const verification = verifyWebhookSignature({
      header: headers["monerail-signature"],
      rawBody,
      secrets: cfg.webhookSecrets,
      nowSec: Math.floor(deps.now() / 1000),
      toleranceSec: cfg.toleranceSec,
    });

    if (!verification.verified) {
      return { verified: false, verificationReason: verification.reason, provider: PROVIDER };
    }

    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody));
    } catch (_e) {
      return { verified: false, verificationReason: "MALFORMED_BODY", provider: PROVIDER };
    }

    if (
      !event ||
      event.object !== "event" ||
      typeof event.id !== "string" ||
      !event.id ||
      typeof event.type !== "string"
    ) {
      return { verified: false, verificationReason: "MALFORMED_EVENT", provider: PROVIDER };
    }

    // Un événement d'un autre monde n'a rien à faire ici (clé de test sur le
    // point de rappel de production, ou l'inverse).
    if (event.livemode !== cfg.expectedLivemode) {
      return { verified: false, verificationReason: "LIVEMODE_MISMATCH", provider: PROVIDER };
    }

    if (!SETTLEMENT_EVENTS.has(event.type)) {
      // Authentique mais sans règlement (cartes, règlements vers notre compte…) :
      // acquitté, sinon Monerails le réémettrait pendant 42 heures.
      return {
        verified: true,
        ignored: true,
        provider: PROVIDER,
        eventId: event.id,
        eventType: event.type,
      };
    }

    const kind = event.type.split(".")[0];
    const announced = event.data?.object;

    if (!announced || typeof announced.id !== "string" || !announced.id) {
      return { verified: false, verificationReason: "MALFORMED_EVENT", provider: PROVIDER };
    }

    // ── Relecture : la seule source qui fait foi ──────────────────────────────
    const read = await retrieve({ kind, providerReference: announced.id });

    if (read.outcome === OUTCOMES.REFUSED) {
      // L'objet n'existe pas dans NOTRE compte Monerails : un rappel signé qui
      // désigne un objet inconnu est suspect. Refusé.
      deps.logger?.error?.("[monerails] rappel signé désignant un objet introuvable", {
        eventId: event.id,
        eventType: event.type,
        httpStatus: read.httpStatus,
      });
      return { verified: false, verificationReason: "RETRIEVAL_NOT_FOUND", provider: PROVIDER };
    }

    if (read.outcome !== OUTCOMES.OK || !read.found) {
      // Lecture impossible pour l'instant : 503, Monerails réessaiera.
      throw createError(503, "Relecture Monerails indisponible", {
        code: "MONERAILS_RETRIEVAL_UNAVAILABLE",
        expose: false,
      });
    }

    const object = read.object;

    if (
      object.id !== announced.id ||
      object.clientReference !== announced.client_reference ||
      object.currency !== announced.currency ||
      object.fields.amount !== announced.amount
    ) {
      deps.logger?.error?.("[monerails] rappel contredit par la relecture", {
        eventId: event.id,
        eventType: event.type,
        providerReference: object.id,
      });
      return { verified: false, verificationReason: "RETRIEVAL_MISMATCH", provider: PROVIDER };
    }

    return {
      verified: true,
      provider: PROVIDER,
      rail: "mobilemoney",
      eventId: event.id,
      eventType: event.type,
      providerReference: object.id,
      txReference: object.clientReference,
      externalStatus: object.status,
      status: object.canonicalStatus,
      amount: object.amount,
      currency: object.currency,
      amountVerified: true,
      reason: object.failureCode,
      raw: object.fields,
    };
  }

  const operatorLists = new Map();

  /** Lit la liste et dit au journal ce qu'elle contient : des NOMS de champs, jamais une valeur. */
  async function readOperatorList(entry, { country, currency }) {
    try {
      const { client } = deps.getClient();
      const res = await client.listOperators({ country, currency });
      if (res.outcome !== OUTCOMES.OK) {
        throw Object.assign(new Error("Liste des opérateurs refusée."), { code: res.error?.code });
      }
      Object.assign(entry, { list: res.data, readAt: deps.now(), failedAt: null });
      logOperatorList(res.data, { country, currency });
    } catch (err) {
      entry.failedAt = deps.now();
      deps.logger?.warn?.(
        "[monerails] liste des opérateurs non lue — CONSÉQUENCE : montants minimum et maximum non vérifiés avant l'envoi",
        { country, currency, code: err?.code || null }
      );
    }
  }

  function logOperatorList(list, { country, currency }) {
    const readable = list.data.filter((item) =>
      Object.values(operatorLimits.DIRECTIONS).some((d) => operatorLimits.limitsOfOperator(item, d, currency))
    ).length;
    const context = { country, currency, operators: list.data.length, readable, fields: operatorLimits.fieldNames(list) };

    if (readable) deps.logger?.info?.("[monerails] montants minimum et maximum lus", context);
    else {
      deps.logger?.warn?.(
        "[monerails] aucun montant minimum ni maximum reconnu — CONSÉQUENCE : le client n'est pas prévenu, l'opérateur tranche à l'envoi",
        context
      );
    }
  }

  /** Liste des opérateurs d'un pays, en mémoire du processus. `null` : inconnue. Ne lève jamais. */
  async function operatorList(target) {
    const key = `${target.country}|${target.currency}`;
    if (!operatorLists.has(key)) operatorLists.set(key, { list: null, readAt: 0, failedAt: null, pending: null });
    const entry = operatorLists.get(key);
    const usable = (maxAge) => (entry.list && deps.now() - entry.readAt < maxAge ? entry.list : null);

    if (usable(OPERATORS_FRESH_MS)) return entry.list;

    const waiting = entry.failedAt !== null && deps.now() - entry.failedAt < OPERATORS_RETRY_MS;
    if (!waiting) {
      if (!entry.pending) {
        entry.pending = readOperatorList(entry, target).finally(() => {
          entry.pending = null;
        });
      }
      await waitAtMost(entry.pending, deps.operatorsWaitMs);
    }
    return usable(OPERATORS_STALE_MS);
  }

  /**
   * Montants acceptés par un opérateur (`direction` : « collection » pour un
   * dépôt, « payout » pour un versement) : `{ min, max }`, ou `null` si inconnu.
   */
  async function amountLimits({ operator, country, currency, direction } = {}) {
    let target;
    try {
      target = {
        code: toMonerailsOperator(operator),
        country: normalizeCountry(country),
        currency: String(currency || "").trim().toUpperCase(),
      };
    } catch (err) {
      if (err instanceof MonerailsRuleError) return null;
      throw err;
    }
    const item = operatorLimits.findOperator(await operatorList(target), target);
    return operatorLimits.limitsOfOperator(item, direction, target.currency);
  }

  return {
    provider: PROVIDER,
    amountLimits,
    collect,
    payout,
    retrieve,
    authorizeCollection,
    resendCollectionOtp,
    parseWebhook,
    mapStatus,
    // Monerails n'offre pas la vérification du nom du titulaire (2026-12-14) :
    // capacité ABSENTE, pas un repli.
    async lookupAccountName() {
      return { supported: false };
    },
  };
}

// Instance du service, GELÉE : aucun appelant ne peut remplacer une méthode de
// l'adaptateur réel. Ses clés ÉNUMÉRABLES sont l'interface d'adaptateur, que
// l'adaptateur de simulation doit reproduire (test de parité) ; la fabrique et
// les outils de test sont posés NON énumérables, hors de cette interface.
const instance = createMonerailsAdapter();
Object.defineProperties(instance, {
  createMonerailsAdapter: { value: createMonerailsAdapter, enumerable: false },
  SETTLEMENT_EVENTS: { value: SETTLEMENT_EVENTS, enumerable: false },
  pickObjectFields: { value: pickObjectFields, enumerable: false },
});
module.exports = Object.freeze(instance);
