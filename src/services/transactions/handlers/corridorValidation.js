"use strict";

const createError = require("http-errors");

/**
 * Validation centrale des corridors PayNoval.
 *
 * Règles :
 * - Le mobile ne doit jamais être la source de vérité finale.
 * - PayNoval interne : pays/devise verrouillés depuis les profils sender + receiver.
 * - Payout externe : pays/devise source depuis le sender PayNoval, destination depuis le rail externe.
 * - Collection externe : pays/devise source depuis le rail externe, destination depuis le receiver PayNoval.
 *
 * Compatible avec le modèle User principal PayNoval :
 * - country
 * - currency
 * - userType
 * - role
 * - accountStatus
 * - isBlocked
 * - hiddenFromTransfers
 * - isLoginDisabled
 * - isSystem
 * - systemType
 * - kycStatus
 */

/**
 * V1 COUNTRIES — the single source of truth of what each country may do.
 *
 *   accountOpening       a PayNoval account can be opened there;
 *   transferPayoutRails  how SOMEONE ELSE receives a transfer there;
 *   depositRails         how an account of that country tops up;
 *   withdrawRails        where an account of that country withdraws to.
 *
 * V1 = DEUX PAYS (décision de l'utilisateur du 2026-11-10) : Côte d'Ivoire et
 * Canada, et rien d'autre. Les six pays d'Europe et des États-Unis, le Mali et
 * le Burkina Faso sont retirés COMPLÈTEMENT (la production n'avait que des
 * comptes de test) : un compte d'un autre pays est refusé
 * (`*_COUNTRY_NOT_SUPPORTED`). Un pays s'ajoute ici, avec ses partenaires.
 *
 * Moyens par pays (2026-11-03 — en V1, AUCUN partenaire carte en Afrique) :
 *   - Canada : dépôt et retrait par CARTE seulement ; un transfert s'y reçoit
 *     sur carte ;
 *   - Côte d'Ivoire : MOBILE MONEY seulement (Orange, MTN, Moov, Wave) —
 *     dépôt, retrait, réception d'un transfert. Aucune carte : ni carte émise
 *     en Afrique, ni versement sur carte vers l'Afrique ;
 *   - un compte africain ne transfère pas non plus vers une carte, où qu'elle
 *     soit : `shared/railPolicy.js#evaluateRegionScope`, qui juge le pays du
 *     COMPTE (celui-ci juge le pays de l'INSTRUMENT).
 * Les deux contrôles sont nécessaires : le pays de l'instrument seul laissait
 * un compte ivoirien payer avec une carte émise ailleurs.
 *
 * `region` feeds `shared/railPolicy.js#evaluateRegionScope`. Mirrored by the
 * mobile app (`tools/countryRegion.js`, pinned by its tests).
 */
const MOBILE_MONEY = "mobilemoney";
const CARD = "card";
// Virement Interac (2026-12-16) : comptes du Canada, en CAD, dépôt et retrait vers soi.
const INTERAC = "interac";

const COUNTRY_RULES = {
  "cote d'ivoire": {
    iso: "CI",
    region: "africa",
    accountOpening: true,
    // Aucune carte en Afrique en V1 (pas de partenaire carte africain).
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [MOBILE_MONEY],
    withdrawRails: [MOBILE_MONEY],
    aliases: [
      "cote d'ivoire",
      "cote d’ivoire",
      "cote divoire",
      "côte d'ivoire",
      "côte d’ivoire",
      "ci",
      "civ",
      "ivory coast",
    ],
    currency: "XOF",
    callingCodes: ["225"],
    mobileOperators: [
      "orange",
      "orange_money",
      "orange_money_ci",
      "mtn",
      "mtn_momo",
      "mtn_money",
      "moov",
      "moov_money",
      "flooz",
      "wave",
      "djamo",
    ],
  },
  /**
   * ZONE XOF EN DESTINATION (2026-12-15, décision du 2026-12-14) : on peut y
   * ENVOYER vers un mobile money (versement Monerails), on n'y ouvre aucun
   * compte, on n'y dépose ni ne retire (`accountOpening: false`, rails de
   * dépôt et de retrait vides). Opérateurs : couverture Monerails lue le
   * 2026-12-15 (`GET /v1/operators` fait foi). Tarification : un prix
   * approuvé est exigé par corridor (`services/pricing/corridorGrid.js`).
   */
  // Sénégal
  "senegal": {
    iso: "SN",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "senegal",
      "sénégal",
      "sn",
      "sen",
    ],
    currency: "XOF",
    callingCodes: ["221"],
    mobileOperators: ["orange", "wave", "free", "emoney"],
  },
  // Bénin
  "benin": {
    iso: "BJ",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "benin",
      "bénin",
      "bj",
      "ben",
    ],
    currency: "XOF",
    callingCodes: ["229"],
    mobileOperators: ["mtn", "moov", "celtiis", "coris"],
  },
  // Togo
  "togo": {
    iso: "TG",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "togo",
      "tg",
      "tgo",
    ],
    currency: "XOF",
    callingCodes: ["228"],
    mobileOperators: ["tmoney", "moov"],
  },
  // Burkina Faso
  "burkina faso": {
    iso: "BF",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "burkina faso",
      "burkina",
      "bf",
      "bfa",
    ],
    currency: "XOF",
    callingCodes: ["226"],
    mobileOperators: ["orange", "moov", "wave"],
  },
  // Mali
  "mali": {
    iso: "ML",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "mali",
      "ml",
      "mli",
    ],
    currency: "XOF",
    callingCodes: ["223"],
    mobileOperators: ["orange", "moov"],
  },
  // Niger
  "niger": {
    iso: "NE",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "niger",
      "ne",
      "ner",
    ],
    currency: "XOF",
    callingCodes: ["227"],
    mobileOperators: ["airtel", "moov", "amanata", "nita", "zamani"],
  },
  // Guinée-Bissau
  "guinee bissau": {
    iso: "GW",
    region: "africa",
    accountOpening: false,
    transferPayoutRails: [MOBILE_MONEY],
    depositRails: [],
    withdrawRails: [],
    aliases: [
      "guinee bissau",
      "guinée-bissau",
      "guinee-bissau",
      "guinea bissau",
      "guinea-bissau",
      "gw",
      "gnb",
    ],
    currency: "XOF",
    callingCodes: ["245"],
    mobileOperators: ["orange"],
  },
  canada: {
    iso: "CA",
    region: "america",
    accountOpening: true,
    // Interac : un tiers au Canada reçoit sur son compte bancaire PAR Interac (2026-12-16).
    transferPayoutRails: [CARD, INTERAC],
    depositRails: [CARD, INTERAC],
    withdrawRails: [CARD, INTERAC],
    aliases: ["canada", "ca", "can"],
    currency: "CAD",
    callingCodes: ["1"],
    mobileOperators: [],
  },
};

function normalizeCountry(v) {
  return String(v || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘`´]/g, "'")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ");
}

function normalizeCurrency(v) {
  const s = String(v || "").trim().toUpperCase();

  if (!s) return "";
  if (s === "€" || s.includes("EUR") || s.includes("EURO")) return "EUR";
  if (s.includes("CAD") || s === "$CAD") return "CAD";
  if (s.includes("USD") || s === "$USD") return "USD";
  if (s.includes("GBP") || s === "£" || s === "£GBP") return "GBP";
  if (s.includes("XOF") || s.includes("FCFA") || s.includes("F CFA") || s.includes("CFA")) return "XOF";
  if (s.includes("XAF")) return "XAF";

  const letters = s.replace(/[^A-Z]/g, "");
  if (letters.length === 3) return letters;

  return s;
}

function normalizeProvider(v) {
  const s = String(v || "").trim().toLowerCase();

  if (!s) return "";
  if (s === "mobile_money" || s === "mobilemoney" || s === "momo") return "mobilemoney";
  if (s === "visa" || s === "stripe" || s === "visa_direct" || s === "card") return "card";
  /* « bank » retiré du périmètre le 2026-09-10 : non normalisé, donc jamais
     reconnu comme un rail valide. Le refus explicite des transactions héritées
     vit dans `providers/providerSelector.js`, qui LÈVE plutôt que de router. */
  if (s === "paynoval" || s === "internal") return "paynoval";

  return s;
}

function normalizeOperator(v) {
  const s = String(v || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  if (!s) return "";

  if (s === "orange") return "orange";
  if (s === "orange_money") return "orange_money";
  if (s === "orange_money_ci") return "orange_money_ci";

  if (s === "mtn") return "mtn";
  if (s === "mtn_momo") return "mtn_momo";
  if (s === "mtn_money") return "mtn_money";

  if (s === "moov") return "moov";
  if (s === "moov_money") return "moov_money";
  if (s === "flooz") return "flooz";

  if (s === "wave") return "wave";

  return s;
}

function getCountryKey(country) {
  const c = normalizeCountry(country);
  if (!c) return "";

  for (const [key, rule] of Object.entries(COUNTRY_RULES)) {
    const aliases = rule.aliases.map(normalizeCountry);
    if (aliases.includes(c)) return key;
  }

  return c;
}

function getCountryRule(country) {
  const key = getCountryKey(country);
  return COUNTRY_RULES[key] || null;
}

/**
 * FAIL CLOSED: the country must allow `rail` for `capability`
 * ("transferPayoutRails" | "depositRails" | "withdrawRails").
 */
function assertCountryCapability({ country, capability, rail, code, message }) {
  const rule = getCountryRule(country);
  const allowed = Array.isArray(rule?.[capability]) ? rule[capability] : [];

  if (!allowed.includes(rail)) {
    fail(422, code, message, { country: getCountryKey(country), capability, rail });
  }
}

/** "africa" | "europe" | "america" — null for a country PayNoval does not serve. */
/**
 * Région d'un pays de COMPTE — c'est elle qui décide de ce qu'un client peut
 * faire (dépôt, retrait, carte, paiement d'invité). Un pays de DESTINATION
 * seulement (`accountOpening: false`, zone XOF du 2026-12-15) n'en a pas : on y
 * reçoit un transfert, rien d'autre — sa capacité est `transferPayoutRails`.
 */
function getCountryRegion(country) {
  const rule = getCountryRule(country);
  if (!rule || rule.accountOpening === false) return null;
  return rule.region || null;
}

function getCurrencyByCountry(country) {
  return getCountryRule(country)?.currency || "";
}

function pickFirst(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return value;
    }
  }

  return "";
}

function fail(status, code, message, details = {}) {
  const err = createError(status, message);
  err.code = code;
  err.details = details;
  throw err;
}

function isSystemAccount(user = {}) {
  return (
    user?.isSystem === true ||
    String(user?.userType || "").trim().toLowerCase() === "system" ||
    !!user?.systemType
  );
}

function isUserBlocked(user = {}) {
  const status = String(user?.status || "").trim().toLowerCase();
  const accountStatus = String(user?.accountStatus || "").trim().toLowerCase();
  const staffStatus = String(user?.staffStatus || "").trim().toLowerCase();

  return (
    user?.isBlocked === true ||
    user?.hiddenFromTransfers === true ||
    user?.isLoginDisabled === true ||
    status === "blocked" ||
    status === "suspended" ||
    status === "disabled" ||
    status === "deleted" ||
    status === "banned" ||
    accountStatus === "blocked" ||
    accountStatus === "frozen" ||
    staffStatus === "suspended" ||
    staffStatus === "disabled"
  );
}

function assertActiveUser(
  user = {},
  { codePrefix = "USER", roleLabel = "utilisateur" } = {}
) {
  if (!user) {
    fail(404, `${codePrefix}_NOT_FOUND`, `${roleLabel} introuvable.`);
  }

  if (user?.isDeleted || user?.deletedAt) {
    fail(
      403,
      `${codePrefix}_DELETED`,
      `Le compte ${roleLabel} n’est plus disponible.`
    );
  }

  if (isSystemAccount(user)) {
    fail(
      403,
      `${codePrefix}_SYSTEM_ACCOUNT_FORBIDDEN`,
      `Ce compte ${roleLabel} est un compte système et ne peut pas être utilisé pour ce transfert.`
    );
  }

  if (isUserBlocked(user)) {
    fail(
      403,
      `${codePrefix}_NOT_ACTIVE`,
      `Le compte ${roleLabel} n’est pas autorisé à effectuer ou recevoir ce transfert.`
    );
  }

  const accountStatus = String(user?.accountStatus || "").trim().toLowerCase();

  if (accountStatus && accountStatus !== "active") {
    fail(
      403,
      `${codePrefix}_ACCOUNT_NOT_ACTIVE`,
      `Le compte ${roleLabel} n’est pas actif.`,
      { accountStatus }
    );
  }
}

function extractUserCountry(user = {}) {
  return pickFirst(
    user?.country,
    user?.profile?.country,
    user?.address?.country,
    user?.residenceCountry,
    user?.selectedCountry,
    user?.countryCode
  );
}

function extractUserCurrency(user = {}) {
  const managed =
    user?.managedCurrency && user.managedCurrency !== "MULTI"
      ? user.managedCurrency
      : "";

  return normalizeCurrency(
    pickFirst(
      user?.currency,
      user?.currencyCode,
      user?.defaultCurrency,
      user?.wallet?.currency,
      user?.wallet?.defaultCurrency,
      managed
    )
  );
}

function assertSupportedCountry(country, { code = "COUNTRY_NOT_SUPPORTED" } = {}) {
  const key = getCountryKey(country);
  const rule = getCountryRule(key);

  if (!key || !rule) {
    fail(
      422,
      code,
      "Ce pays n’est pas encore supporté par PayNoval pour ce corridor.",
      { country, normalizedCountry: key }
    );
  }

  return key;
}

function assertSameCountry({
  selectedCountry,
  detectedCountry,
  code = "COUNTRY_MISMATCH",
  message = "Le pays sélectionné ne correspond pas au pays réel.",
}) {
  const selected = getCountryKey(selectedCountry);
  const detected = getCountryKey(detectedCountry);

  if (!selected || !detected) return;

  if (selected !== detected) {
    fail(422, code, message, {
      selectedCountry,
      detectedCountry,
      selectedCountryKey: selected,
      detectedCountryKey: detected,
    });
  }
}

function assertCurrencyForCountry({
  country,
  currency,
  code = "CURRENCY_COUNTRY_MISMATCH",
}) {
  const countryKey = assertSupportedCountry(country, { code: "COUNTRY_NOT_SUPPORTED" });
  const expectedCurrency = getCurrencyByCountry(countryKey);
  const actualCurrency = normalizeCurrency(currency);

  if (expectedCurrency && !actualCurrency) return expectedCurrency;

  if (actualCurrency !== expectedCurrency) {
    fail(
      422,
      code,
      `La devise ${actualCurrency || "inconnue"} ne correspond pas au pays sélectionné. Devise attendue : ${expectedCurrency}.`,
      {
        country,
        countryKey,
        actualCurrency,
        expectedCurrency,
      }
    );
  }

  return expectedCurrency;
}

function buildCorridorSnapshot({
  flow,
  rail,
  lockedBy,
  sourceCountry,
  targetCountry,
  sourceCurrency,
  targetCurrency,
  extra = {},
}) {
  return {
    version: 1,
    flow,
    rail,
    lockedBy,
    sourceCountry: getCountryKey(sourceCountry) || sourceCountry || "",
    targetCountry: getCountryKey(targetCountry) || targetCountry || "",
    sourceCurrency: normalizeCurrency(sourceCurrency),
    targetCurrency: normalizeCurrency(targetCurrency),
    lockedAt: new Date().toISOString(),
    ...extra,
  };
}

function validatePaynovalUserProfile({
  user,
  requestedCountry,
  requestedCurrency,
  roleLabel = "utilisateur",
  codePrefix = "USER",
}) {
  assertActiveUser(user, { codePrefix, roleLabel });

  const profileCountry = extractUserCountry(user);
  const profileCurrency =
    extractUserCurrency(user) || getCurrencyByCountry(profileCountry);

  if (!profileCountry) {
    fail(
      422,
      `${codePrefix}_COUNTRY_MISSING`,
      `Le pays du compte ${roleLabel} est introuvable.`,
      {
        userId: String(user?._id || user?.id || ""),
        email: user?.email || null,
      }
    );
  }

  const profileCountryKey = assertSupportedCountry(profileCountry, {
    code: `${codePrefix}_COUNTRY_NOT_SUPPORTED`,
  });

  // Un pays sans ouverture de compte n'en détient aucun (aucun en V1 : les deux pays en ouvrent).
  if (getCountryRule(profileCountryKey)?.accountOpening !== true) {
    fail(
      422,
      `${codePrefix}_COUNTRY_NOT_SUPPORTED`,
      `PayNoval n’ouvre pas de compte dans le pays du compte ${roleLabel}.`,
      { profileCountry: profileCountryKey }
    );
  }

  if (!profileCurrency) {
    fail(
      422,
      `${codePrefix}_CURRENCY_MISSING`,
      `La devise du compte ${roleLabel} est introuvable.`,
      {
        profileCountry,
        userId: String(user?._id || user?.id || ""),
        email: user?.email || null,
      }
    );
  }

  if (requestedCountry) {
    assertSameCountry({
      selectedCountry: requestedCountry,
      detectedCountry: profileCountryKey,
      code: `${codePrefix}_COUNTRY_MISMATCH`,
      message: `Le pays sélectionné ne correspond pas au pays réel du compte ${roleLabel}.`,
    });
  }

  const normalizedRequestedCurrency = normalizeCurrency(requestedCurrency);

  if (
    normalizedRequestedCurrency &&
    normalizedRequestedCurrency !== profileCurrency
  ) {
    fail(
      422,
      `${codePrefix}_CURRENCY_MISMATCH`,
      `Le compte ${roleLabel} utilise uniquement la devise ${profileCurrency}.`,
      {
        requestedCurrency: normalizedRequestedCurrency,
        profileCurrency,
        profileCountry: profileCountryKey,
      }
    );
  }

  const localCurrency = assertCurrencyForCountry({
    country: profileCountryKey,
    currency: profileCurrency,
    code: `${codePrefix}_LOCAL_CURRENCY_INVALID`,
  });

  return {
    country: profileCountryKey,
    currency: localCurrency || profileCurrency,
  };
}

function detectCountryFromPhone(phone, selectedCountry = "") {
  const digits = String(phone || "").replace(/[^\d]/g, "");
  const selected = getCountryKey(selectedCountry);

  if (!digits) return "";

  /**
   * Indicatifs des pays servis, LUS dans `COUNTRY_RULES` (2026-12-15) : la liste
   * écrite en dur oubliait le Bénin, le Togo, le Niger et la Guinée-Bissau ; un
   * pays ajouté à la table est désormais reconnu ici sans autre modification.
   * L'Amérique du Nord (« 1 ») reste traitée plus bas.
   */
  for (const [key, rule] of Object.entries(COUNTRY_RULES)) {
    for (const code of rule.callingCodes || []) {
      if (code === "1") continue;
      if (digits.startsWith(`00${code}`) || digits.startsWith(code)) return key;
    }
  }
  if (digits.startsWith("00237") || digits.startsWith("237")) return "cameroun";

  if (digits.startsWith("0033") || digits.startsWith("33")) return "france";
  if (digits.startsWith("0032") || digits.startsWith("32")) return "belgique";
  if (digits.startsWith("0049") || digits.startsWith("49")) return "allemagne";

  if (digits.startsWith("1")) return "north_america";

  if (selected === "cote d'ivoire" && digits.length === 10) return "cote d'ivoire";
  if (selected === "france" && digits.length === 10 && digits.startsWith("0")) return "france";
  if ((selected === "canada" || selected === "usa") && digits.length === 10) return "north_america";

  return "";
}

function phoneCountryMatchesSelectedCountry(selectedCountry, detectedPhoneCountry) {
  const selected = getCountryKey(selectedCountry);
  const detected = getCountryKey(detectedPhoneCountry);

  if (!selected || !detectedPhoneCountry) return false;

  if (detectedPhoneCountry === "north_america") {
    return selected === "canada" || selected === "usa";
  }

  return selected === detected;
}

function assertMobileOperatorAllowed({ country, operator }) {
  const countryKey = assertSupportedCountry(country, {
    code: "COUNTRY_NOT_SUPPORTED",
  });

  const rule = getCountryRule(countryKey);
  const op = normalizeOperator(operator);

  if (!rule.mobileOperators.length) {
    fail(
      422,
      "MOBILE_MONEY_NOT_AVAILABLE_FOR_COUNTRY",
      "Mobile Money n’est pas disponible pour ce pays.",
      { country: countryKey, operator }
    );
  }

  if (!op) {
    fail(
      400,
      "MOBILE_MONEY_OPERATOR_REQUIRED",
      "Opérateur Mobile Money requis.",
      { country: countryKey }
    );
  }

  if (!rule.mobileOperators.includes(op)) {
    fail(
      422,
      "OPERATOR_NOT_ALLOWED_FOR_COUNTRY",
      "Cet opérateur Mobile Money n’est pas disponible pour le pays sélectionné.",
      {
        country: countryKey,
        operator,
        normalizedOperator: op,
        allowedOperators: rule.mobileOperators,
      }
    );
  }
}

function pickPhone(body = {}, direction = "target") {
  if (direction === "source") {
    return pickFirst(
      body.fromPhone,
      body.phoneNumber,
      body.senderPhone,
      body.recipientPhone,
      body.recipientInfo?.phone,
      body.recipientInfo?.numero,
      body.beneficiary?.phoneNumber,
      body.beneficiary?.phone
    );
  }

  return pickFirst(
    body.toPhone,
    body.phoneNumber,
    body.recipientPhone,
    body.recipient,
    body.recipientInfo?.phone,
    body.recipientInfo?.numero,
    body.beneficiary?.phoneNumber,
    body.beneficiary?.phone
  );
}

function pickOperator(body = {}) {
  return pickFirst(
    body.operator,
    body.operatorName,
    body.recipientInfo?.operator,
    body.beneficiary?.operator,
    body.metadata?.provider,
    body.meta?.provider
  );
}

function validateMobileMoneyRail({
  body = {},
  selectedCountry,
  currency,
  direction = "target",
  flow,
}) {
  const phone = pickPhone(body, direction);
  const operator = pickOperator(body);

  if (!phone) {
    fail(
      400,
      direction === "source"
        ? "SOURCE_MOBILE_MONEY_PHONE_REQUIRED"
        : "MOBILE_MONEY_PHONE_REQUIRED",
      direction === "source"
        ? "Numéro Mobile Money source requis."
        : "Numéro Mobile Money destinataire requis."
    );
  }

  const detectedPhoneCountry = detectCountryFromPhone(phone, selectedCountry);

  let effectiveCountry = selectedCountry;

  if (!effectiveCountry && detectedPhoneCountry && detectedPhoneCountry !== "north_america") {
    effectiveCountry = detectedPhoneCountry;
  }

  if (!effectiveCountry) {
    fail(
      422,
      direction === "source"
        ? "SOURCE_COUNTRY_REQUIRED"
        : "DESTINATION_COUNTRY_REQUIRED",
      direction === "source"
        ? "Pays source requis pour vérifier le numéro Mobile Money."
        : "Pays destinataire requis pour vérifier le numéro Mobile Money."
    );
  }

  const effectiveCountryKey = assertSupportedCountry(effectiveCountry, {
    code: direction === "source"
      ? "SOURCE_COUNTRY_NOT_SUPPORTED"
      : "DESTINATION_COUNTRY_NOT_SUPPORTED",
  });

  if (!phoneCountryMatchesSelectedCountry(effectiveCountryKey, detectedPhoneCountry)) {
    fail(
      422,
      direction === "source"
        ? "SOURCE_PHONE_COUNTRY_MISMATCH"
        : "PHONE_COUNTRY_MISMATCH",
      direction === "source"
        ? "Le numéro Mobile Money source ne correspond pas au pays source sélectionné."
        : "Le numéro Mobile Money destinataire ne correspond pas au pays sélectionné.",
      {
        selectedCountry: effectiveCountryKey,
        detectedPhoneCountry,
      }
    );
  }

  assertMobileOperatorAllowed({
    country: effectiveCountryKey,
    operator,
  });

  const lockedCurrency = assertCurrencyForCountry({
    country: effectiveCountryKey,
    currency,
    code:
      direction === "source"
        ? "SOURCE_MOBILE_MONEY_CURRENCY_MISMATCH"
        : "MOBILE_MONEY_CURRENCY_MISMATCH",
  });

  return {
    country: effectiveCountryKey,
    currency: lockedCurrency || normalizeCurrency(currency),
    snapshot: buildCorridorSnapshot({
      flow,
      rail: direction === "source" ? "mobilemoney_source" : "mobilemoney",
      lockedBy: "phone_prefix_operator",
      sourceCountry:
        direction === "source"
          ? effectiveCountryKey
          : body.fromCountry || body.sourceCountry || body.country,
      targetCountry:
        direction === "source"
          ? body.toCountry || body.targetCountry || body.destinationCountry || body.country
          : effectiveCountryKey,
      sourceCurrency:
        direction === "source"
          ? lockedCurrency || currency
          : body.currencySource || body.senderCurrencyCode,
      targetCurrency:
        direction === "source"
          ? body.currencyTarget || body.localCurrencyCode
          : lockedCurrency || currency,
      extra: {
        phoneCountry: detectedPhoneCountry,
        operator,
        direction,
      },
    }),
  };
}

/**
 * ⚠️ `validateBankRail` A ÉTÉ RETIRÉE le 2026-08-26 avec le rail bancaire (§1).
 *
 * Elle validait l'IBAN et le pays du compte bancaire pour les flux
 * `PAYNOVAL_TO_BANK_PAYOUT` et `BANK_TRANSFER_TO_PAYNOVAL`. Ces flux n'existent
 * plus : plus aucune demande ne les produit (`flowResolver` côté passerelle),
 * plus aucun adapter ne les sert, et le modèle ne les accepte plus.
 *
 * Les validations de mobile money et de carte restent, évidemment.
 */


function validateCardRail({
  body = {},
  selectedCountry,
  currency,
  direction = "target",
  flow,
}) {
  const cardCountry = pickFirst(
    direction === "source" ? body.sourceCardCountry : body.cardCountry,
    body.cardCountry,
    body.binCountry,
    body.recipientInfo?.cardCountry,
    body.beneficiary?.cardCountry,
    body.metadata?.cardCountry,
    body.meta?.cardCountry
  );

  if (!cardCountry) {
    fail(
      422,
      direction === "source"
        ? "SOURCE_CARD_COUNTRY_UNVERIFIED"
        : "CARD_COUNTRY_UNVERIFIED",
      direction === "source"
        ? "Impossible de vérifier le pays de la carte source."
        : "Impossible de vérifier le pays de la carte destinataire.",
      { selectedCountry }
    );
  }

  const cardCountryKey = assertSupportedCountry(cardCountry, {
    code: direction === "source"
      ? "SOURCE_CARD_COUNTRY_NOT_SUPPORTED"
      : "CARD_COUNTRY_NOT_SUPPORTED",
  });

  const effectiveCountry = selectedCountry || cardCountryKey;

  assertSameCountry({
    selectedCountry: effectiveCountry,
    detectedCountry: cardCountryKey,
    code:
      direction === "source"
        ? "SOURCE_CARD_COUNTRY_MISMATCH"
        : "CARD_COUNTRY_MISMATCH",
    message:
      direction === "source"
        ? "La carte source ne correspond pas au pays source sélectionné."
        : "La carte destinataire ne correspond pas au pays sélectionné.",
  });

  const lockedCurrency = assertCurrencyForCountry({
    country: cardCountryKey,
    currency,
    code:
      direction === "source"
        ? "SOURCE_CARD_CURRENCY_MISMATCH"
        : "CARD_CURRENCY_MISMATCH",
  });

  return {
    country: cardCountryKey,
    currency: lockedCurrency || normalizeCurrency(currency),
    snapshot: buildCorridorSnapshot({
      flow,
      rail: direction === "source" ? "card_source" : "card",
      lockedBy: "card_country",
      sourceCountry:
        direction === "source"
          ? cardCountryKey
          : body.fromCountry || body.sourceCountry || body.country,
      targetCountry:
        direction === "source"
          ? body.toCountry || body.targetCountry || body.destinationCountry || body.country
          : cardCountryKey,
      sourceCurrency:
        direction === "source"
          ? lockedCurrency || currency
          : body.currencySource || body.senderCurrencyCode,
      targetCurrency:
        direction === "source"
          ? body.currencyTarget || body.localCurrencyCode
          : lockedCurrency || currency,
      extra: {
        cardCountry: cardCountryKey,
        direction,
      },
    }),
  };
}

function validateInternalPaynovalCorridor({
  body = {},
  sender = null,
  receiver = null,
  sourceCountry,
  targetCountry,
  currencySource,
  currencyTarget,
}) {
  const senderLock = validatePaynovalUserProfile({
    user: sender,
    requestedCountry: sourceCountry,
    requestedCurrency: currencySource,
    roleLabel: "expéditeur",
    codePrefix: "SENDER",
  });

  const receiverLock = validatePaynovalUserProfile({
    user: receiver,
    requestedCountry: targetCountry,
    requestedCurrency: currencyTarget,
    roleLabel: "destinataire",
    codePrefix: "RECIPIENT",
  });

  const snapshot = buildCorridorSnapshot({
    flow: "PAYNOVAL_INTERNAL_TRANSFER",
    rail: "paynoval_internal",
    lockedBy: "sender_and_recipient_profiles",
    sourceCountry: senderLock.country,
    targetCountry: receiverLock.country,
    sourceCurrency: senderLock.currency,
    targetCurrency: receiverLock.currency,
    extra: {
      senderUserId: String(sender?._id || sender?.id || ""),
      receiverUserId: String(receiver?._id || receiver?.id || ""),
      senderEmail: sender?.email || "",
      receiverEmail: receiver?.email || "",
    },
  });

  return {
    ok: true,
    sourceCountry: senderLock.country,
    targetCountry: receiverLock.country,
    currencySource: senderLock.currency,
    currencyTarget: receiverLock.currency,
    senderCountry: senderLock.country,
    senderCurrency: senderLock.currency,
    recipientCountry: receiverLock.country,
    recipientCurrency: receiverLock.currency,
    snapshot,
  };
}

/**
 * VIREMENT INTERAC (2026-12-16) — dépôt et retrait d'un compte du CANADA, en
 * CAD, vers / depuis SES PROPRES coordonnées. Jamais un transfert à un tiers :
 * un « TRANSFER » ou un « send » sans type est refusé (le flux, lui, ne
 * distingue pas — voir `flowHelpers.resolveExternalFlow`). Le pays et la devise
 * viennent du PROFIL, l'appelant ne peut que les confirmer.
 */
function validateInteracRail({ body = {}, user = null, selectedCountry, currency, direction }) {
  const accountCountry = getCountryKey(extractUserCountry(user || {}));
  if (accountCountry !== "canada") {
    fail(422, "INTERAC_NOT_AVAILABLE_FOR_COUNTRY", "Interac est réservé aux comptes du Canada.");
  }
  if (selectedCountry && getCountryKey(selectedCountry) && getCountryKey(selectedCountry) !== "canada") {
    fail(422, "INTERAC_NOT_AVAILABLE_FOR_COUNTRY", "Interac est réservé aux comptes du Canada.");
  }
  if (normalizeCurrency(currency) !== "CAD") {
    fail(422, "INTERAC_CURRENCY_NOT_SUPPORTED", "Interac fonctionne en dollars canadiens seulement.");
  }

  let operation = "DEPOSIT";
  if (direction === "target") {
    // Retrait vers SOI ou transfert à un TIERS (2026-12-16) : le type est EXIGÉ,
    // jamais deviné (un « send » sans type ne choisit pas qui reçoit l'argent).
    operation = String(body.txType || body.transactionType || "").trim().toUpperCase();
    if (!["WITHDRAW", "TRANSFER"].includes(operation)) {
      fail(422, "INTERAC_OPERATION_TYPE_REQUIRED", "Précisez s'il s'agit d'un retrait ou d'un transfert.");
    }
  }

  return {
    country: "canada",
    currency: "CAD",
    snapshot: { rail: INTERAC, direction, operation, ownContactOnly: operation !== "TRANSFER" },
  };
}

function validateOutboundExternalCorridor({
  flow,
  body = {},
  senderUser = null,
  fromCountry,
  toCountry,
  currencySource,
  currencyTarget,
}) {
  const senderLock = validatePaynovalUserProfile({
    user: senderUser,
    requestedCountry: fromCountry,
    requestedCurrency: currencySource,
    roleLabel: "expéditeur",
    codePrefix: "SENDER",
  });

  const destination = normalizeProvider(body.destination || body.destinationUi);
  let target;

  if (flow === "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" || destination === "mobilemoney") {
    target = validateMobileMoneyRail({
      body,
      selectedCountry: toCountry,
      currency: currencyTarget,
      direction: "target",
      flow,
    });
  } else if (flow === "PAYNOVAL_TO_CARD_PAYOUT" || destination === "card") {
    target = validateCardRail({
      body,
      selectedCountry: toCountry,
      currency: currencyTarget,
      direction: "target",
      flow,
    });
  } else if (flow === "PAYNOVAL_TO_INTERAC_PAYOUT") {
    target = validateInteracRail({ body, user: senderUser, selectedCountry: toCountry, currency: currencyTarget, direction: "target" });
  } else {
    fail(
      400,
      "UNSUPPORTED_OUTBOUND_CORRIDOR",
      "Corridor externe sortant non supporté.",
      { flow, destination }
    );
  }

  /**
   * V1 capabilities of the destination country. A withdrawal goes to the
   * user's own instrument (`withdrawRails`); a transfer is received by someone
   * else (`transferPayoutRails` : carte au Canada, mobile money en Côte
   * d'Ivoire — aucune carte en Afrique).
   */
  // Same test as the branch above: it chose the card rail or the mobile money one.
  const payoutRail =
    flow === "PAYNOVAL_TO_INTERAC_PAYOUT"
      ? INTERAC
      : flow === "PAYNOVAL_TO_CARD_PAYOUT" || (flow !== "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" && destination === "card")
        ? CARD
        : MOBILE_MONEY;
  // Interac : retrait vers soi OU transfert à un tiers, selon le type EXIGÉ (`validateInteracRail`).
  const isWithdrawal =
    payoutRail === INTERAC
      ? target.snapshot?.operation === "WITHDRAW"
      : String(body.action || "").trim().toLowerCase() === "withdraw";
  assertCountryCapability({
    country: target.country,
    capability: isWithdrawal ? "withdrawRails" : "transferPayoutRails",
    rail: payoutRail,
    code: isWithdrawal ? "WITHDRAW_RAIL_NOT_AVAILABLE_FOR_COUNTRY" : "PAYOUT_RAIL_NOT_AVAILABLE_FOR_COUNTRY",
    message: isWithdrawal
      ? "Ce moyen de retrait n’est pas disponible pour ce pays."
      : "Ce pays ne reçoit pas de transfert par ce moyen (carte au Canada ; mobile money en Côte d’Ivoire).",
  });

  const snapshot = buildCorridorSnapshot({
    flow,
    rail: target.snapshot?.rail || "external_payout",
    lockedBy: "sender_profile_and_destination_rail",
    sourceCountry: senderLock.country,
    targetCountry: target.country,
    sourceCurrency: senderLock.currency,
    targetCurrency: target.currency,
    extra: {
      senderUserId: String(senderUser?._id || senderUser?.id || ""),
      senderEmail: senderUser?.email || "",
      destinationRailSnapshot: target.snapshot,
    },
  });

  return {
    ok: true,
    lockedSourceCountry: senderLock.country,
    lockedTargetCountry: target.country,
    lockedSourceCurrency: senderLock.currency,
    lockedTargetCurrency: target.currency,
    snapshot,
  };
}

function validateInboundExternalCorridor({
  flow,
  body = {},
  receiverUser = null,
  fromCountry,
  toCountry,
  currencySource,
  currencyTarget,
}) {
  const receiverLock = validatePaynovalUserProfile({
    user: receiverUser,
    requestedCountry: toCountry,
    requestedCurrency: currencyTarget,
    roleLabel: "récepteur PayNoval",
    codePrefix: "RECEIVER",
  });

  let source;

  if (flow === "MOBILEMONEY_COLLECTION_TO_PAYNOVAL") {
    source = validateMobileMoneyRail({
      body,
      selectedCountry: fromCountry,
      currency: currencySource,
      direction: "source",
      flow,
    });
  } else if (flow === "CARD_TOPUP_TO_PAYNOVAL") {
    source = validateCardRail({
      body,
      selectedCountry: fromCountry,
      currency: currencySource,
      direction: "source",
      flow,
    });
  } else if (flow === "INTERAC_COLLECTION_TO_PAYNOVAL") {
    source = validateInteracRail({ body, user: receiverUser, selectedCountry: fromCountry, currency: currencySource, direction: "source" });
  } else {
    fail(
      400,
      "UNSUPPORTED_INBOUND_CORRIDOR",
      "Corridor externe entrant non supporté.",
      { flow }
    );
  }

  assertCountryCapability({
    country: source.country,
    capability: "depositRails",
    rail: flow === "CARD_TOPUP_TO_PAYNOVAL" ? CARD : flow === "INTERAC_COLLECTION_TO_PAYNOVAL" ? INTERAC : MOBILE_MONEY,
    code: "DEPOSIT_RAIL_NOT_AVAILABLE_FOR_COUNTRY",
    message: "Ce moyen de dépôt n’est pas disponible pour ce pays.",
  });

  const snapshot = buildCorridorSnapshot({
    flow,
    rail: "external_to_paynoval",
    lockedBy: "source_rail_and_receiver_profile",
    sourceCountry: source.country,
    targetCountry: receiverLock.country,
    sourceCurrency: source.currency,
    targetCurrency: receiverLock.currency,
    extra: {
      receiverUserId: String(receiverUser?._id || receiverUser?.id || ""),
      receiverEmail: receiverUser?.email || "",
      sourceRailSnapshot: source.snapshot,
    },
  });

  return {
    ok: true,
    lockedSourceCountry: source.country,
    lockedTargetCountry: receiverLock.country,
    lockedSourceCurrency: source.currency,
    lockedTargetCurrency: receiverLock.currency,
    snapshot,
  };
}

module.exports = {
  validateInteracRail,
  COUNTRY_RULES,
  assertCountryCapability,
  getCountryRegion,
  extractUserCountry,
  normalizeCountry,
  normalizeCurrency,
  normalizeProvider,
  normalizeOperator,
  getCountryKey,
  getCurrencyByCountry,
  validatePaynovalUserProfile,
  validateInternalPaynovalCorridor,
  validateOutboundExternalCorridor,
  validateInboundExternalCorridor,
};