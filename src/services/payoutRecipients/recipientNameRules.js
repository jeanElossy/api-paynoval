"use strict";

/**
 * ============================================================================
 * NOM DU TITULAIRE D'UN NUMÉRO DE VERSEMENT — RÈGLES PURES (2026-12-12)
 * ============================================================================
 *
 * Décision de l'utilisateur du 2026-12-12 : pour un transfert vers un mobile
 * money ou une carte, le lien de réclamation (code SMS + réponse) RESTE la
 * règle. On AJOUTE, avant l'envoi, le nom du titulaire du numéro, vérifié
 * auprès de l'opérateur : c'est la parade contre l'erreur de numéro, celle
 * de la « confirmation du bénéficiaire » (Confirmation of Payee) des banques
 * britanniques, de Revolut et de Wise.
 *
 * Trois règles portées ici :
 *
 *   1. JAMAIS de nom inventé, JAMAIS de « vérifié » supposé. Seul un
 *      `{ supported: true, outcome: "FOUND" }` explicite, avec un nom
 *      exploitable, produit `verified: true`. Tout le reste est « non
 *      vérifié », avec sa raison.
 *   2. Le nom sort MASQUÉ (« AWA K. ») : prénom en entier, initiale du nom.
 *      Assez pour reconnaître son destinataire, trop peu pour constituer un
 *      annuaire numéro → identité (contre l'énumération).
 *   3. Le périmètre vient de `COUNTRY_RULES` (Tx-Core), la seule source de
 *      vérité des pays et des opérateurs : on ne vérifie pas un nom pour un
 *      versement que le moteur refuserait.
 *
 * Module PUR : aucune base, aucun réseau. Testé par
 * `test/payoutRecipientVerify.test.js`.
 */

const createError = require("http-errors");

const { COUNTRY_RULES } = require("../transactions/handlers/corridorValidation");
const { COUNTRY_DIAL } = require("../../utils/phone");
const { normalizeE164 } = require("../transferClaims/claimRules");

/** Issue d'une consultation chez l'opérateur (forme normalisée des adaptateurs). */
const LOOKUP_OUTCOMES = Object.freeze({
  FOUND: "FOUND",
  NOT_FOUND: "NOT_FOUND",
  UNAVAILABLE: "UNAVAILABLE",
});

/** Raison d'un « non vérifié », telle que la route la rend. */
const VERIFY_REASONS = Object.freeze({
  UNSUPPORTED: "UNSUPPORTED",
  NOT_FOUND: "NOT_FOUND",
  UNAVAILABLE: "UNAVAILABLE",
});

const VERIFY_REASON_VALUES = Object.freeze(Object.values(VERIFY_REASONS));

/** Rails servis par cette vérification. `paynoval` montre déjà le nom du compte. */
const RAIL_ALIASES = Object.freeze({
  mobilemoney: "mobilemoney",
  mobile_money: "mobilemoney",
  "mobile-money": "mobilemoney",
  momo: "mobilemoney",
  card: "card",
});

/**
 * Opérateurs mobile money → nom CANONIQUE de l'adaptateur. Même table que
 * `flowHelpers.normalizeProviderAlias` et `providerExecutorRegistry` : un
 * alias inconnu est REFUSÉ, jamais ramené à un opérateur par défaut.
 */
/**
 * Opérateurs mobile money : le CATALOGUE UNIQUE (`monerailsRules`, zone XOF du
 * 2026-12-15) — chaque nom canonique vaut pour lui-même — plus les anciens
 * alias. Une quatrième liste écrite en dur avait divergé du catalogue.
 */
const MOBILE_MONEY_OPERATOR_ALIASES = Object.freeze({
  ...Object.fromEntries(
    Object.keys(require("../../providers/monerails/monerailsRules").MOBILE_MONEY_OPERATOR_CATALOG).map((k) => [k, k])
  ),
  orange_money: "orange",
  orange_money_ci: "orange",
  orangemoney: "orange",
  mtn_momo: "mtn",
  mtn_money: "mtn",
  moov_money: "moov",
  flooz: "moov",
  free_money: "free",
  t_money: "tmoney",
  airtel_money: "airtel",
});

const CARD_PROVIDER_ALIASES = Object.freeze({
  visa_direct: "visa_direct",
  visadirect: "visa_direct",
});

/** Bornes de forme de l'entrée : au-delà, ce n'est pas un numéro ni un opérateur. */
const MAX_FIELD_LENGTH = 64;

/** Prénom affiché : borné, un opérateur ne doit pas pouvoir remplir l'écran. */
const MAX_FIRST_NAME_CHARS = 40;

const VERIFY_ERRORS = Object.freeze({
  INVALID_REQUEST: { status: 400, message: "Rail, opérateur et numéro du destinataire requis." },
  RECIPIENT_PHONE_INVALID: {
    status: 400,
    message: "Numéro du destinataire invalide : format international attendu (par exemple +225…).",
  },
  PAYOUT_RAIL_NOT_SUPPORTED: {
    status: 422,
    message: "La vérification du nom concerne les versements vers un mobile money ou une carte.",
  },
  PAYOUT_PROVIDER_NOT_SUPPORTED: { status: 422, message: "Opérateur non pris en charge." },
  DESTINATION_COUNTRY_NOT_SUPPORTED: {
    status: 422,
    message: "Ce pays n'est pas desservi en mobile money.",
  },
  OPERATOR_NOT_ALLOWED_FOR_COUNTRY: {
    status: 422,
    message: "Cet opérateur Mobile Money n’est pas disponible pour ce pays.",
  },
});

/**
 * Erreur codée. Le message est FIXE : il ne cite jamais le numéro ni
 * l'opérateur reçus (le gestionnaire d'erreurs journalise le message).
 */
function verifyError(code) {
  const def = VERIFY_ERRORS[code];
  return createError(def.status, def.message, { code });
}

function key(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

/**
 * Le pays mobile money d'un numéro E.164, d'après `COUNTRY_RULES` : un pays
 * qui reçoit les transferts par mobile money et dont l'indicatif préfixe le
 * numéro. Les bornes de longueur locale viennent de `utils/phone.js` — sans
 * elles, `+2250700` passerait pour un numéro.
 */
function findMobileMoneyDestination(digits, countryRules = COUNTRY_RULES) {
  for (const [countryKey, rule] of Object.entries(countryRules)) {
    if (!Array.isArray(rule?.transferPayoutRails) || !rule.transferPayoutRails.includes("mobilemoney")) {
      continue;
    }

    for (const dial of rule.callingCodes || []) {
      if (!digits.startsWith(String(dial))) continue;

      const dialRule = Object.values(COUNTRY_DIAL).find((d) => d.dial === String(dial));
      return { countryKey, rule, dial: String(dial), dialRule: dialRule || null };
    }
  }

  return null;
}

/**
 * Valide et normalise `{ rail, provider, phone }`.
 *
 * Le numéro est exigé au format INTERNATIONAL : on ne devine jamais un
 * indicatif (`utils/phone.js` : deviner un indicatif, c'est deviner un
 * destinataire). Espaces, points, tirets et parenthèses sont tolérés.
 *
 * @returns {{ rail: "mobilemoney"|"card", provider: string, phoneE164: string, country: string|null }}
 * @throws erreur codée (`VERIFY_ERRORS`)
 */
function normalizeVerifyInput(body, { countryRules = COUNTRY_RULES } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw verifyError("INVALID_REQUEST");
  }

  const { rail, provider, phone } = body;

  const wellFormed = [rail, provider, phone].every(
    (v) => typeof v === "string" && v.trim() !== "" && v.length <= MAX_FIELD_LENGTH
  );
  if (!wellFormed) throw verifyError("INVALID_REQUEST");

  const railKey = RAIL_ALIASES[key(rail)];
  if (!railKey) throw verifyError("PAYOUT_RAIL_NOT_SUPPORTED");

  /* Carte : le numéro est celui qui recevra le lien par SMS, de n'importe quel
     pays (Europe, Amérique) — aucune table africaine ne s'y applique. */
  if (railKey === "card") {
    const cardProvider = CARD_PROVIDER_ALIASES[key(provider).replace(/-/g, "_")];
    if (!cardProvider) throw verifyError("PAYOUT_PROVIDER_NOT_SUPPORTED");

    const phoneE164 = normalizeE164(phone);
    if (!phoneE164) throw verifyError("RECIPIENT_PHONE_INVALID");

    return { rail: "card", provider: cardProvider, phoneE164, country: null };
  }

  const operator = MOBILE_MONEY_OPERATOR_ALIASES[key(provider).replace(/-/g, "_")];
  if (!operator) throw verifyError("PAYOUT_PROVIDER_NOT_SUPPORTED");

  const phoneE164 = normalizeE164(phone);
  if (!phoneE164) throw verifyError("RECIPIENT_PHONE_INVALID");

  const digits = phoneE164.slice(1);
  const destination = findMobileMoneyDestination(digits, countryRules);
  if (!destination) throw verifyError("DESTINATION_COUNTRY_NOT_SUPPORTED");

  /* Sans bornes de longueur connues pour cet indicatif, on ne sait pas lire le
     numéro : refus (fermeture), jamais « on suppose qu'il est bon ». */
  const local = digits.length - destination.dial.length;
  const bounds = destination.dialRule;
  if (!bounds || local < bounds.localMin || local > bounds.localMax) {
    throw verifyError("RECIPIENT_PHONE_INVALID");
  }

  const allowed = new Set(
    (destination.rule.mobileOperators || [])
      .map((op) => MOBILE_MONEY_OPERATOR_ALIASES[key(op)])
      .filter(Boolean)
  );
  if (!allowed.has(operator)) throw verifyError("OPERATOR_NOT_ALLOWED_FOR_COUNTRY");

  return { rail: "mobilemoney", provider: operator, phoneE164, country: destination.countryKey };
}

/**
 * Un morceau de nom venu de l'opérateur : donnée EXTERNE, donc nettoyée.
 * Ne restent que les lettres (accents compris), les marques diacritiques,
 * l'espace, l'apostrophe, le point et le tiret. NFC d'abord : un « é » écrit
 * en deux caractères (e + accent) redevient un seul caractère.
 */
function cleanNamePart(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\s'’.-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Première lettre (et ses accents combinés) d'un nom, en majuscule. */
function initialOf(part) {
  const m = String(part || "").match(/\p{L}\p{M}*/u);
  return m ? m[0].toUpperCase() : "";
}

/**
 * Nom masqué : prénom en entier, initiale du nom. « Awa Koné » → « AWA K. ».
 *
 *   - `firstName` / `lastName` structurés : utilisés tels quels (un prénom
 *     composé — « Marie-Claire », « Jean Pierre » — reste entier) ;
 *   - sinon `fullName`, lu « prénom … nom » : premier mot = prénom, dernier
 *     mot = nom. ⚠️ Un opérateur qui écrit « NOM PRÉNOM » ferait afficher le
 *     nom de famille : un adaptateur DOIT rendre les champs structurés quand
 *     l'opérateur les fournit ;
 *   - un seul des deux : on rend ce qu'on a (« AWA », ou « K. ») ;
 *   - rien d'exploitable : `null` — jamais un nom fabriqué.
 *
 * @returns {string|null}
 */
function maskHolderName(holder = {}) {
  let first = cleanNamePart(holder?.firstName);
  let last = cleanNamePart(holder?.lastName);

  if (!initialOf(first) && !initialOf(last)) {
    const words = cleanNamePart(holder?.fullName).split(" ").filter((w) => initialOf(w));
    if (!words.length) return null;
    first = words[0];
    last = words.length > 1 ? words[words.length - 1] : "";
  }

  const shownFirst = initialOf(first)
    ? Array.from(first.toUpperCase()).slice(0, MAX_FIRST_NAME_CHARS).join("").trim()
    : "";
  const lastInitial = initialOf(last);

  const masked = [shownFirst, lastInitial ? `${lastInitial}.` : ""].filter(Boolean).join(" ");
  return masked || null;
}

/**
 * Résultat d'adaptateur → réponse de la route.
 *
 * Échec en FERMETURE : seul `supported === true` + `outcome === "FOUND"` +
 * un nom masquable donne `verified: true`. Une forme inattendue n'est jamais
 * lue comme un succès.
 */
function toVerifyResponse(result) {
  if (!result || result.supported !== true) {
    return { verified: false, reason: VERIFY_REASONS.UNSUPPORTED };
  }

  if (result.outcome === LOOKUP_OUTCOMES.FOUND) {
    const holderNameMasked = maskHolderName(result.holder || {});
    return holderNameMasked
      ? { verified: true, holderNameMasked }
      : { verified: false, reason: VERIFY_REASONS.UNAVAILABLE };
  }

  if (result.outcome === LOOKUP_OUTCOMES.NOT_FOUND) {
    return { verified: false, reason: VERIFY_REASONS.NOT_FOUND };
  }

  return { verified: false, reason: VERIFY_REASONS.UNAVAILABLE };
}

/** Le code de résultat journalisé — le seul, avec l'identifiant du compte. */
function outcomeCode(response) {
  return response?.verified === true ? "VERIFIED" : response?.reason || VERIFY_REASONS.UNAVAILABLE;
}

module.exports = {
  LOOKUP_OUTCOMES,
  VERIFY_REASONS,
  VERIFY_REASON_VALUES,
  VERIFY_ERRORS,
  MOBILE_MONEY_OPERATOR_ALIASES,
  CARD_PROVIDER_ALIASES,
  MAX_FIELD_LENGTH,
  MAX_FIRST_NAME_CHARS,
  normalizeVerifyInput,
  findMobileMoneyDestination,
  cleanNamePart,
  maskHolderName,
  toVerifyResponse,
  outcomeCode,
};
