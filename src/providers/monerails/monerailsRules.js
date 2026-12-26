"use strict";

/**
 * ============================================================================
 * MONERAILS — RÈGLES PURES
 * ============================================================================
 *
 * Tout ce qui se DÉCIDE pour parler à Monerails vit ici, sans réseau, sans base,
 * sans `process.env` lu au chargement : conversion des montants, numéros,
 * opérateurs, classement d'une réponse HTTP, vérification de la signature d'un
 * rappel. Le client (`monerailsClient.js`) et l'adaptateur
 * (`../mobilemoney/monerailsAdapter.js`) ne font qu'appliquer ces règles.
 *
 * Référence : documentation publique https://docs.monerails.com/ et sa
 * spécification OpenAPI (version 2026-10-30), lues le 2026-12-14. Une règle qui
 * repose sur un point que la documentation ne tranche pas le dit en commentaire.
 *
 * ── Posture ─────────────────────────────────────────────────────────────────
 * Le chemin de l'argent échoue en FERMETURE (règle B.2) : une donnée absente,
 * illisible ou incohérente lève, elle ne prend jamais de valeur par défaut. Un
 * statut inconnu n'est ni un succès ni un échec. Une réponse dont on ne sait
 * pas si elle a créé un mouvement d'argent est INCERTAINE, jamais « échouée » :
 * déclarer échoué un versement peut-être parti rendrait les fonds à
 * l'expéditeur pendant que le bénéficiaire les reçoit.
 */

const crypto = require("crypto");

/* -------------------------------------------------------------------------- */
/* Hôte et environnement                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Adresse FIXE, écrite dans le code et non lue de l'environnement : une
 * variable d'adresse permettrait d'envoyer la clé secrète et les ordres de
 * paiement vers un hôte choisi par quiconque modifie la configuration. Monerails
 * n'a qu'une adresse pour le test et le réel ; c'est la clé qui choisit le monde.
 */
const MONERAILS_BASE_URL = "https://api.monerails.com/v1";

const KEY_MODES = Object.freeze({ TEST: "test", LIVE: "live" });

/** `mr_test_…` ⇒ test, `mr_live_…` ⇒ réel, tout le reste ⇒ `null`. */
function keyModeOf(apiKey) {
  const key = String(apiKey || "").trim();
  if (/^mr_test_[A-Za-z0-9_-]{8,}$/.test(key)) return KEY_MODES.TEST;
  if (/^mr_live_[A-Za-z0-9_-]{8,}$/.test(key)) return KEY_MODES.LIVE;
  return null;
}

/**
 * Cloisonnement des clés : la production n'accepte QUE la clé réelle, tout autre
 * environnement QUE la clé de test.
 *
 *   - une clé de test en production : les clients croiraient payer et rien ne
 *     bougerait ;
 *   - une clé réelle hors production : un poste de développement ou un serveur
 *     de recette déplacerait de l'argent réel.
 *
 * Rend `{ ok: true, keyMode }` ou `{ ok: false, code, message }` — jamais la clé.
 */
function checkKeyForEnvironment({ apiKey, isProduction }) {
  const keyMode = keyModeOf(apiKey);

  if (!String(apiKey || "").trim()) {
    return { ok: false, code: "MONERAILS_KEY_MISSING", message: "MONERAILS_API_KEY absente." };
  }

  if (!keyMode) {
    return {
      ok: false,
      code: "MONERAILS_KEY_MALFORMED",
      message: "MONERAILS_API_KEY ne commence ni par mr_test_ ni par mr_live_.",
    };
  }

  if (isProduction && keyMode !== KEY_MODES.LIVE) {
    return {
      ok: false,
      code: "MONERAILS_TEST_KEY_IN_PRODUCTION",
      message:
        "Clé de TEST Monerails en production : refusée (aucun paiement réel ne partirait). " +
        "Sur un serveur de recette, poser APP_ENV=staging.",
    };
  }

  if (!isProduction && keyMode !== KEY_MODES.TEST) {
    return {
      ok: false,
      code: "MONERAILS_LIVE_KEY_OUTSIDE_PRODUCTION",
      message: "Clé RÉELLE Monerails hors production : refusée (de l'argent réel bougerait).",
    };
  }

  return { ok: true, keyMode };
}

/* -------------------------------------------------------------------------- */
/* Montants — entiers en unités mineures                                      */
/* -------------------------------------------------------------------------- */

/**
 * Facteur entre l'unité et l'unité mineure attendue par Monerails.
 *
 * Documentation « Amounts » : XAF / XOF s'expriment à l'unité ; CDF, GMD, NGN,
 * KES, GHS et TZS en centièmes, et en MULTIPLES DE 100 (donc en unités entières).
 * GNF, UGX et RWF n'ont pas de subdivision (ISO 4217). Une devise absente de la
 * table est refusée : on ne devine pas une échelle sur une frontière monétaire.
 */
const MINOR_UNIT_FACTOR = Object.freeze({
  XOF: 1,
  XAF: 1,
  GNF: 1,
  UGX: 1,
  RWF: 1,
  CDF: 100,
  GMD: 100,
  NGN: 100,
  KES: 100,
  GHS: 100,
  TZS: 100,
});

/** Devises acceptées par `POST /v1/collections` (OpenAPI : ni NGN, ni GMD). */
const COLLECTION_CURRENCIES = Object.freeze(
  new Set(["XAF", "XOF", "GNF", "CDF", "KES", "GHS", "UGX", "TZS", "RWF"])
);

/** Devises acceptées par `POST /v1/payouts`. */
const PAYOUT_CURRENCIES = Object.freeze(
  new Set(["XAF", "XOF", "GNF", "CDF", "NGN", "KES", "GHS", "UGX", "TZS", "RWF"])
);

class MonerailsRuleError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = "MonerailsRuleError";
    this.code = code;
    this.status = status;
    this.statusCode = status;
    this.expose = true;
  }
}

function normalizeCurrency(currency) {
  return String(currency || "").trim().toUpperCase();
}

/**
 * Montant PayNoval (unités) → entier Monerails (unités mineures).
 *
 * Toutes les devises Monerails exigent des UNITÉS ENTIÈRES (XOF sans
 * subdivision ; les autres en multiples de 100 centièmes). Un montant
 * fractionnaire est donc REFUSÉ, jamais arrondi : arrondir sur la frontière
 * prestataire paierait un montant qu'aucun devis n'a annoncé.
 */
function toMinorUnits(amount, currency, { allowed } = {}) {
  const cur = normalizeCurrency(currency);
  const factor = MINOR_UNIT_FACTOR[cur];

  if (!factor) {
    throw new MonerailsRuleError(
      "MONERAILS_CURRENCY_UNSUPPORTED",
      `Devise ${cur || "(absente)"} non servie pour le mobile money.`
    );
  }

  if (allowed && !allowed.has(cur)) {
    throw new MonerailsRuleError(
      "MONERAILS_CURRENCY_UNSUPPORTED",
      `Devise ${cur} non acceptée pour cette opération.`
    );
  }

  if (amount === null || amount === undefined || amount === "") {
    throw new MonerailsRuleError("MONERAILS_AMOUNT_INVALID", "Montant absent.");
  }

  const value = typeof amount === "number" ? amount : Number(String(amount).trim());

  if (!Number.isFinite(value) || value <= 0) {
    throw new MonerailsRuleError("MONERAILS_AMOUNT_INVALID", "Montant invalide ou nul.");
  }

  if (!Number.isInteger(value)) {
    throw new MonerailsRuleError(
      "MONERAILS_AMOUNT_NOT_WHOLE",
      `Montant ${cur} non entier : seules des unités entières sont acceptées.`
    );
  }

  const minor = value * factor;

  if (!Number.isSafeInteger(minor)) {
    throw new MonerailsRuleError("MONERAILS_AMOUNT_INVALID", "Montant hors bornes.");
  }

  return minor;
}

/** Entier Monerails (unités mineures) → montant en unités. Lève si illisible. */
function fromMinorUnits(minor, currency) {
  const cur = normalizeCurrency(currency);
  const factor = MINOR_UNIT_FACTOR[cur];

  if (!factor) {
    throw new MonerailsRuleError(
      "MONERAILS_CURRENCY_UNSUPPORTED",
      `Devise ${cur || "(absente)"} non servie pour le mobile money.`
    );
  }

  if (!Number.isSafeInteger(minor) || minor < 0) {
    throw new MonerailsRuleError("MONERAILS_AMOUNT_INVALID", "Montant prestataire illisible.");
  }

  return minor / factor;
}

/* -------------------------------------------------------------------------- */
/* Pays, numéros, opérateurs                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Indicatif téléphonique de chaque pays servi par Monerails (22 marchés, page
 * tarifs). Sert à refuser un numéro dont l'indicatif ne correspond pas au pays
 * déclaré : un tel ordre partirait chez un abonné d'un autre pays.
 */
const CALLING_CODE_BY_COUNTRY = Object.freeze({
  CI: "225",
  SN: "221",
  BJ: "229",
  TG: "228",
  BF: "226",
  ML: "223",
  NE: "227",
  GW: "245",
  CM: "237",
  GA: "241",
  TD: "235",
  CG: "242",
  CF: "236",
  CD: "243",
  GN: "224",
  GM: "220",
  GH: "233",
  NG: "234",
  KE: "254",
  UG: "256",
  TZ: "255",
  RW: "250",
});

/**
 * Pays d'un numéro INTERNATIONAL complet, lu sur son indicatif. Les 22
 * indicatifs servis ont tous trois chiffres et sont distincts : la lecture est
 * déterministe, rien n'est deviné. Numéro illisible ou indicatif non servi ⇒
 * `null` (l'appelant refuse, il ne choisit pas un pays à la place du client).
 */
const COUNTRY_BY_CALLING_CODE = Object.freeze(
  Object.fromEntries(Object.entries(CALLING_CODE_BY_COUNTRY).map(([iso, code]) => [code, iso]))
);

function countryFromPhone(phone) {
  const raw = String(phone ?? "").trim().replace(/[\s().-]/g, "");
  if (!/^\+?[1-9]\d{7,14}$/.test(raw)) return null;
  return COUNTRY_BY_CALLING_CODE[raw.replace(/^\+/, "").slice(0, 3)] || null;
}

/**
 * Noms usuels (français et anglais, sans accents) des 22 marchés → ISO-2. Une
 * transaction peut porter le NOM du pays (`countrySource` / `countryDest`) ; un
 * nom absent de la table est refusé, jamais deviné.
 */
const COUNTRY_NAME_TO_ISO = Object.freeze({
  "COTE D'IVOIRE": "CI",
  "COTE DIVOIRE": "CI",
  "IVORY COAST": "CI",
  SENEGAL: "SN",
  BENIN: "BJ",
  TOGO: "TG",
  "BURKINA FASO": "BF",
  BURKINA: "BF",
  MALI: "ML",
  NIGER: "NE",
  "GUINEE-BISSAU": "GW",
  "GUINEE BISSAU": "GW",
  "GUINEA-BISSAU": "GW",
  "GUINEA BISSAU": "GW",
  CAMEROUN: "CM",
  CAMEROON: "CM",
  GABON: "GA",
  TCHAD: "TD",
  CHAD: "TD",
  CONGO: "CG",
  "REPUBLIQUE DU CONGO": "CG",
  "REPUBLIC OF THE CONGO": "CG",
  "CENTRAFRIQUE": "CF",
  "REPUBLIQUE CENTRAFRICAINE": "CF",
  "CENTRAL AFRICAN REPUBLIC": "CF",
  "RD CONGO": "CD",
  "RDC": "CD",
  "REPUBLIQUE DEMOCRATIQUE DU CONGO": "CD",
  "DEMOCRATIC REPUBLIC OF THE CONGO": "CD",
  GUINEE: "GN",
  GUINEA: "GN",
  GAMBIE: "GM",
  GAMBIA: "GM",
  GHANA: "GH",
  NIGERIA: "NG",
  KENYA: "KE",
  OUGANDA: "UG",
  UGANDA: "UG",
  TANZANIE: "TZ",
  TANZANIA: "TZ",
  RWANDA: "RW",
});

function normalizeCountry(country) {
  const folded = String(country || "")
    .trim()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[’‘`´]/g, "'")
    .replace(/\s+/g, " ")
    .toUpperCase();
  const iso = folded.length === 2 ? folded : COUNTRY_NAME_TO_ISO[folded] || "";
  if (!CALLING_CODE_BY_COUNTRY[iso]) {
    throw new MonerailsRuleError(
      "MONERAILS_COUNTRY_UNSUPPORTED",
      `Pays ${folded || "(absent)"} non servi pour le mobile money.`
    );
  }
  return iso;
}

/**
 * Numéro → chiffres internationaux SANS « + », forme des numéros de test de la
 * documentation (`2252100000001`) et des réponses (`customer.phone`).
 *
 * Confirmé par écrit par Monerails (2026-12-25) : numéro international SANS le
 * « + ». Aucun indicatif n'est deviné : le numéro doit
 * arriver déjà international, et son indicatif doit être celui du pays.
 */
function toMonerailsPhone(phone, country) {
  const iso = normalizeCountry(country);
  const compact = String(phone || "").replace(/[\s().-]/g, "");

  if (!/^\+?[1-9]\d{7,14}$/.test(compact)) {
    throw new MonerailsRuleError(
      "MONERAILS_PHONE_INVALID",
      "Numéro au format international exigé."
    );
  }

  const digits = compact.replace(/^\+/, "");

  if (!digits.startsWith(CALLING_CODE_BY_COUNTRY[iso])) {
    throw new MonerailsRuleError(
      "MONERAILS_PHONE_COUNTRY_MISMATCH",
      "L'indicatif du numéro ne correspond pas au pays."
    );
  }

  return digits;
}

/**
 * NUMÉROS DE TEST (2026-12-26). En mode test, ces pays n'acceptent que ces numéros
 * (`400 test_phone_required` sinon), et personne n'y reçoit de SMS : le client garde
 * donc le sien dans PayNoval, seul l'ordre envoyé porte le numéro de test.
 * Dépôts et versements, tous opérateurs. ML et NE : https://docs.monerails.com/testing/ ;
 * les six autres : réponses écrites de Monerails. TOUS les pays servis y sont : un pays
 * ajouté sans numéro fait échouer `testPhones.test.js`, on le demande, jamais on l'invente.
 */
const TEST_PHONE_NUMBERS = Object.freeze({
  CI: Object.freeze({ success: "2252100000001", failure: "2252100000003" }),
  ML: Object.freeze({ success: "22300000001", failure: "22300000003" }),
  NE: Object.freeze({ success: "22700000001", failure: "22700000003" }),
  SN: Object.freeze({ success: "221700000001", failure: "221700000003" }),
  BJ: Object.freeze({ success: "22900000001", failure: "22900000003" }),
  TG: Object.freeze({ success: "22800000001", failure: "22800000003" }),
  BF: Object.freeze({ success: "22660000001", failure: "22660000003" }),
  GW: Object.freeze({ success: "245000000001", failure: "245000000003" }),
});

/**
 * Numéro de l'ordre envoyé. JAMAIS remplacé avec une clé réelle ni en production :
 * il faut la clé `mr_test_` ET un monde de test, sinon le vrai numéro part tel quel.
 */
function phoneForOrder(phone, country, cfg) {
  const isTestWorld = cfg?.keyCheck?.keyMode === KEY_MODES.TEST && cfg.expectedLivemode === false;
  const numbers = isTestWorld ? TEST_PHONE_NUMBERS[country] : null;
  if (!numbers || Object.values(numbers).includes(phone)) return phone;
  return cfg.testPhoneResult === "failure" ? numbers.failure : numbers.success;
}

/**
 * Opérateurs PayNoval → codes Monerails (`GET /v1/operators`). Table CLOSE : un
 * opérateur inconnu est refusé, jamais remplacé par un autre.
 */
/**
 * CATALOGUE DES OPÉRATEURS mobile money servis par Monerails (couverture lue le
 * 2026-12-15, docs.monerails.com/coverage) : nom CANONIQUE PayNoval → code de
 * l'API Monerails + nom affiché à l'utilisateur. Le pays de chaque opérateur
 * est dans `COUNTRY_RULES` (`corridorValidation.js`). La liste
 * `GET /v1/operators` de Monerails fait foi : un opérateur fermé chez eux
 * refuse l'ordre (`operator_unsupported`), jamais un repli vers un autre.
 */
const MOBILE_MONEY_OPERATOR_CATALOG = Object.freeze({
  orange: Object.freeze({ code: "ORANGE", name: "Orange Money" }),
  mtn: Object.freeze({ code: "MTN", name: "MTN MoMo" }),
  moov: Object.freeze({ code: "MOOV", name: "Moov Money" }),
  wave: Object.freeze({ code: "WAVE", name: "Wave" }),
  djamo: Object.freeze({ code: "DJAMO", name: "Djamo" }),
  free: Object.freeze({ code: "FREE", name: "Mixx by Yas" }),
  emoney: Object.freeze({ code: "EMONEY", name: "E-money" }),
  celtiis: Object.freeze({ code: "CELTIIS", name: "Celtiis Cash" }),
  coris: Object.freeze({ code: "CORIS", name: "Coris Money" }),
  tmoney: Object.freeze({ code: "TMONEY", name: "Mixx by Yas" }),
  airtel: Object.freeze({ code: "AIRTEL", name: "Airtel Money" }),
  amanata: Object.freeze({ code: "AMANATA", name: "Amanata" }),
  nita: Object.freeze({ code: "NITA", name: "Nita" }),
  zamani: Object.freeze({ code: "ZAMANI", name: "Zamani Cash" }),
});

const OPERATOR_CODES = Object.freeze({
  ...Object.fromEntries(Object.entries(MOBILE_MONEY_OPERATOR_CATALOG).map(([k, v]) => [k, v.code])),
  // Anciens alias, toujours acceptés.
  orange_money: "ORANGE",
  orangemoney: "ORANGE",
  orange_money_ci: "ORANGE",
  mtn_momo: "MTN",
  mtn_money: "MTN",
  moov_money: "MOOV",
  flooz: "MOOV",
  free_money: "FREE",
  t_money: "TMONEY",
  airtel_money: "AIRTEL",
});

function toMonerailsOperator(operator) {
  const key = String(operator || "").trim().toLowerCase();
  const code = OPERATOR_CODES[key];

  if (!code) {
    throw new MonerailsRuleError(
      "MONERAILS_OPERATOR_UNSUPPORTED",
      `Opérateur ${key || "(absent)"} non servi pour le mobile money.`
    );
  }

  return code;
}

/** Nom du payeur ou du bénéficiaire : 2 à 80 caractères (OpenAPI). */
function requirePartyName(name, code = "MONERAILS_PARTY_NAME_REQUIRED") {
  const clean = String(name || "").replace(/\s+/g, " ").trim();

  if (clean.length < 2) {
    throw new MonerailsRuleError(code, "Nom du titulaire absent : Monerails l'exige.");
  }

  return clean.slice(0, 80);
}

/* -------------------------------------------------------------------------- */
/* Références et idempotence                                                  */
/* -------------------------------------------------------------------------- */

/** `client_reference` : 64 caractères au plus, `[A-Za-z0-9_.:/-]`. */
function toClientReference(reference) {
  const ref = String(reference || "").trim();

  if (!/^[A-Za-z0-9_.:/-]{1,64}$/.test(ref)) {
    throw new MonerailsRuleError(
      "MONERAILS_REFERENCE_INVALID",
      "Référence de transaction absente ou hors format."
    );
  }

  return ref;
}

/**
 * Clé d'idempotence STABLE pour un ordre : la même transaction rejouée donne la
 * même clé, donc Monerails rend le même objet au lieu d'en créer un second
 * (conservée 24 h). `attempt` ne change QUE pour un nouvel essai après un refus
 * DÉFINITIF de Monerails (aucun objet créé), par exemple un solde insuffisant.
 */
function idempotencyKeyFor(kind, reference, attempt = 1) {
  const ref = toClientReference(reference);
  if (!["collection", "payout"].includes(kind)) {
    throw new MonerailsRuleError("MONERAILS_KIND_INVALID", `Type d'ordre inconnu : ${kind}`, 500);
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new MonerailsRuleError("MONERAILS_ATTEMPT_INVALID", "Rang d'essai invalide.", 500);
  }
  return attempt === 1 ? `paynoval:${kind}:${ref}` : `paynoval:${kind}:${ref}:${attempt}`;
}

/* -------------------------------------------------------------------------- */
/* Statuts                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Vocabulaire Monerails → vocabulaire des adaptateurs PayNoval
 * (`completed | processing | failed | cancelled | pending`).
 *
 * Collections : pending → requires_otp | processing → succeeded | failed | expired.
 * Payouts     : pending → processing → succeeded | failed.
 *
 * Un statut inconnu rend `pending` : ni succès ni échec. Les valeurs
 * génériques de la simulation (`PENDING`, `REQUIRES_ACTION`) passent aussi par
 * ici (`providers/sandbox/sandboxAdapters.js` emprunte `mapStatus`).
 */
function mapStatus(status) {
  switch (String(status || "").trim().toLowerCase()) {
    case "succeeded":
      return "completed";
    case "pending":
    case "processing":
    case "requires_otp":
    case "requires_action":
      return "processing";
    case "failed":
    case "expired":
      return "failed";
    default:
      return "pending";
  }
}

const FINAL_STATUSES = Object.freeze({
  collection: Object.freeze(new Set(["succeeded", "failed", "expired"])),
  payout: Object.freeze(new Set(["succeeded", "failed"])),
});

function isFinalStatus(kind, status) {
  const set = FINAL_STATUSES[kind];
  return Boolean(set && set.has(String(status || "").toLowerCase()));
}

/* -------------------------------------------------------------------------- */
/* Classement d'une réponse HTTP                                              */
/* -------------------------------------------------------------------------- */

const OUTCOMES = Object.freeze({
  OK: "ok",
  /** Monerails a refusé l'ordre : AUCUN objet n'a été créé. */
  REFUSED: "refused",
  /** On ne sait pas si un objet a été créé : à résoudre par relecture. */
  UNCERTAIN: "uncertain",
  /** Versement refusé faute de solde Monerails (402) : rien n'a été créé. */
  INSUFFICIENT_LIQUIDITY: "insufficient_liquidity",
});

/**
 * Classe une réponse (ou une absence de réponse).
 *
 *   - pas de réponse, délai dépassé, 5xx : INCERTAIN — Monerails ne mémorise pas
 *     les 5xx, l'ordre a pu partir ou non ;
 *   - 409 `idempotency_key_in_use` : le même ordre est EN COURS chez eux ;
 *   - 422 `idempotency_key_reused` : un objet EXISTE sous cette clé (corps
 *     différent, défaut de notre côté) — surtout pas un refus ;
 *   - 429 : limite de débit — rien n'est créé, mais on ne le sait pas mieux que
 *     pour un 5xx ; on le traite comme incertain et la relecture tranche ;
 *   - 402 `balance_insufficient` : refus sans objet, pour manque de liquidité ;
 *   - tout autre 4xx : refus DÉFINITIF, aucun objet.
 */
function classifyResponse({ status, errorCode, networkError = false }) {
  if (networkError || !Number.isInteger(status)) return OUTCOMES.UNCERTAIN;
  if (status >= 200 && status < 300) return OUTCOMES.OK;
  if (status >= 500) return OUTCOMES.UNCERTAIN;
  if (status === 429) return OUTCOMES.UNCERTAIN;

  const code = String(errorCode || "").toLowerCase();

  if (status === 409 && code === "idempotency_key_in_use") return OUTCOMES.UNCERTAIN;
  if (code === "idempotency_key_reused") return OUTCOMES.UNCERTAIN;
  if (status === 402 && code === "balance_insufficient") return OUTCOMES.INSUFFICIENT_LIQUIDITY;
  if (status >= 400 && status < 500) return OUTCOMES.REFUSED;

  return OUTCOMES.UNCERTAIN;
}

/* -------------------------------------------------------------------------- */
/* Signature des rappels                                                      */
/* -------------------------------------------------------------------------- */

const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

/**
 * `Monerail-Signature: t=<unix>,v1=<hex>[,v1=<hex>…]` — plusieurs `v1` pendant
 * une rotation du secret. Rend `null` sur toute forme inattendue.
 */
function parseSignatureHeader(header) {
  const raw = String(header || "").trim();
  if (!raw || raw.length > 2048) return null;

  let timestamp = null;
  const signatures = [];

  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) return null;

    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();

    if (key === "t") {
      if (timestamp !== null || !/^\d{1,12}$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === "v1") {
      if (!/^[0-9a-f]{64}$/i.test(value)) return null;
      signatures.push(value.toLowerCase());
    }
    // Un autre schéma (v0, v2…) est ignoré : seul v1 est documenté.
  }

  if (timestamp === null || signatures.length === 0) return null;

  return { timestamp, signatures };
}

function timingSafeHexEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Vérifie un rappel : HMAC-SHA256 de `"<t>.<corps brut>"` avec le secret
 * `whsec_…` COMPLET, hexadécimal minuscule, comparaison à temps constant,
 * horodatage à ±`toleranceSec` (passé ET futur : un horodatage du futur n'a
 * aucune raison d'exister et rallongerait la fenêtre de rejeu).
 *
 * `secrets` : le secret courant, et le précédent pendant une rotation.
 * Rend `{ verified: true }` ou `{ verified: false, reason }`.
 */
function verifyWebhookSignature({
  header,
  rawBody,
  secrets,
  nowSec,
  toleranceSec = DEFAULT_WEBHOOK_TOLERANCE_SEC,
}) {
  const usable = (Array.isArray(secrets) ? secrets : [])
    .map((s) => String(s || "").trim())
    .filter(Boolean);

  if (usable.length === 0) return { verified: false, reason: "MISSING_SECRET" };

  if (rawBody === undefined || rawBody === null) {
    return { verified: false, reason: "MISSING_RAW_BODY" };
  }

  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
  if (!body) return { verified: false, reason: "MISSING_RAW_BODY" };

  if (!String(header || "").trim()) return { verified: false, reason: "MISSING_HEADER" };

  const parsed = parseSignatureHeader(header);
  if (!parsed) return { verified: false, reason: "MALFORMED_HEADER" };

  const tolerance = Number.isFinite(toleranceSec) && toleranceSec > 0
    ? Math.min(toleranceSec, 600)
    : DEFAULT_WEBHOOK_TOLERANCE_SEC;

  if (!Number.isFinite(nowSec) || Math.abs(nowSec - parsed.timestamp) > tolerance) {
    return { verified: false, reason: "TIMESTAMP_OUT_OF_TOLERANCE" };
  }

  const signedPayload = `${parsed.timestamp}.${body}`;

  for (const secret of usable) {
    const expected = crypto
      .createHmac("sha256", secret)
      .update(signedPayload, "utf8")
      .digest("hex");

    for (const candidate of parsed.signatures) {
      if (timingSafeHexEqual(expected, candidate)) return { verified: true };
    }
  }

  return { verified: false, reason: "BAD_SIGNATURE" };
}

/* -------------------------------------------------------------------------- */
/* Action demandée au payeur (collection)                                     */
/* -------------------------------------------------------------------------- */

/**
 * `next_action` d'une collection → forme PayNoval, en liste blanche.
 *
 *   - `customer_approval` : le payeur valide sur son téléphone ;
 *   - `otp` : le payeur saisit un code dans l'app, transmis par
 *     `POST /v1/collections/{id}/authorize` ;
 *   - `redirect` : page de l'opérateur, https seulement. Clé RÉELLE
 *     (`trustReceivedPage`) : l'adresse reçue est suivie, comme Monerails le
 *     demande par écrit (2026-12-26) et comme `redirect_to_url` de Stripe ; elle
 *     vient de leur API, jointe à une adresse fixe avec notre clé. Clé de TEST :
 *     seulement les hôtes de `redirectHosts`, leur simulateur rendant une page
 *     sans serveur (`api-sandbox.partner.com`).
 *
 * Le texte `message` de Monerails n'est PAS transmis : l'app affiche ses propres
 * textes, traduits, selon le type. Le code USSD de secours l'est, s'il est sûr.
 */
function sanitizeCollectionNextAction(nextAction, { redirectHosts = [], trustReceivedPage = false } = {}) {
  if (!nextAction || typeof nextAction !== "object") return null;

  const type = String(nextAction.type || "").trim().toLowerCase();
  const ussd = String(nextAction.ussd_code || "").trim();
  const ussdCode = /^[*#0-9]{2,40}$/.test(ussd) ? ussd : null;

  if (type === "customer_approval") {
    return { type: "mobile_money_approval", ussdCode };
  }

  if (type === "otp") {
    return { type: "mobile_money_otp", ussdCode };
  }

  if (type === "redirect") {
    let url;
    try {
      url = new URL(String(nextAction.url || ""));
    } catch (_e) {
      return { type: "mobile_money_redirect_unavailable" };
    }

    const allowed = new Set(
      (Array.isArray(redirectHosts) ? redirectHosts : [])
        .map((h) => String(h || "").trim().toLowerCase())
        .filter(Boolean)
    );

    const known = allowed.has(url.hostname.toLowerCase());
    if (
      url.protocol !== "https:" || url.username || url.password ||
      !(known || (trustReceivedPage === true && isPublicSite(url)))
    ) {
      return { type: "mobile_money_redirect_unavailable" };
    }

    return { type: "mobile_money_redirect", url: url.toString() };
  }

  return null;
}

/** Un vrai site : un nom de domaine, au port habituel. Ni adresse IP, ni machine locale. */
function isPublicSite(url) {
  return url.port === "" && /^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}$/i.test(url.hostname) &&
    !/\.(local|localhost|internal|test|invalid|example)$/i.test(url.hostname);
}

/**
 * Site d'une page d'opérateur REFUSÉE, pour le journal ; `null` si rien n'a été
 * refusé. Le site seul : le reste de l'adresse vaut autorisation de paiement.
 */
function refusedRedirectHost(nextAction, options) {
  if (sanitizeCollectionNextAction(nextAction, options)?.type !== "mobile_money_redirect_unavailable") return null;
  try {
    return new URL(String(nextAction.url)).hostname || "illisible";
  } catch (_e) {
    return "illisible";
  }
}

/** Code saisi par le payeur : 4 à 8 chiffres (documentation `authorize`). */
function requireOtp(otp) {
  const value = String(otp || "").trim();
  if (!/^\d{4,8}$/.test(value)) {
    throw new MonerailsRuleError("MONERAILS_OTP_INVALID", "Code de validation invalide.", 400);
  }
  return value;
}

module.exports = {
  MONERAILS_BASE_URL,
  KEY_MODES,
  keyModeOf,
  checkKeyForEnvironment,
  MINOR_UNIT_FACTOR,
  COLLECTION_CURRENCIES,
  PAYOUT_CURRENCIES,
  MonerailsRuleError,
  toMinorUnits,
  fromMinorUnits,
  CALLING_CODE_BY_COUNTRY,
  COUNTRY_NAME_TO_ISO,
  normalizeCountry,
  toMonerailsPhone,
  countryFromPhone,
  TEST_PHONE_NUMBERS,
  phoneForOrder,
  OPERATOR_CODES,
  toMonerailsOperator,
  MOBILE_MONEY_OPERATOR_CATALOG,
  requirePartyName,
  toClientReference,
  idempotencyKeyFor,
  mapStatus,
  isFinalStatus,
  OUTCOMES,
  classifyResponse,
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  parseSignatureHeader,
  verifyWebhookSignature,
  sanitizeCollectionNextAction,
  refusedRedirectHost,
  requireOtp,
};
