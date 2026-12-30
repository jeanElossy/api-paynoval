"use strict";

/**
 * ============================================================================
 * UN FAIT, UNE VALEUR — entrée unique de `/initiate` (2026-12-24)
 * ============================================================================
 *
 * Un même fait voyage sous plusieurs noms (`amount` / `amountSource`,
 * `toEmail` / `email` / `recipientInfo.email`, `phoneNumber` / `toPhone`…), et
 * chaque étape lisait le sien. Il suffisait d'en envoyer DEUX différents : le
 * contrôle anti-blanchiment jugeait 5 $ vers un ami, le moteur envoyait
 * 5 000 $ à quelqu'un d'autre. Même leurre pour le numéro mobile money : le
 * numéro vérifié par SMS n'était pas forcément celui débité.
 *
 * Comme Stripe et Adyen, la requête est ramenée à une seule lecture AVANT tout
 * contrôle :
 *   - deux valeurs qui se contredisent ⇒ 400 `CONTRADICTORY_FIELDS`. On ne
 *     choisit pas à la place du client (règle B.2) ;
 *   - sinon, chaque nom présent est réécrit avec LA valeur retenue : aucune
 *     étape, présente ou future, ne peut plus en lire une autre.
 *
 * Deux écritures d'un même fait (« 07 00… » et « +2250700… », « FCFA » et
 * « XOF ») ne se contredisent pas.
 *
 * Module PUR : ni base, ni réseau.
 */

const createError = require("http-errors");
const { readAmount } = require("../../../utils/montant");
const { toE164 } = require("../../../utils/phone");
const { normalizeCurrency } = require("../../../utils/currency");
const { getCountryKey } = require("../handlers/corridorValidation");

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v) => (v === undefined || v === null || typeof v === "object" ? "" : String(v).trim());
const low = (v) => text(v).toLowerCase();

function contradiction(fact) {
  return createError(400, "La demande contient deux valeurs différentes pour la même information.", {
    code: "CONTRADICTORY_FIELDS",
    details: { fact },
  });
}

const read = (body, path) => path.split(".").reduce((o, k) => (isObject(o) ? o[k] : undefined), body);

function write(body, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  const holder = keys.reduce((o, k) => (isObject(o) ? o[k] : undefined), body);
  if (isObject(holder)) holder[last] = value;
}

/**
 * @param {string[]} paths noms du fait, du plus au moins fiable
 * @param {(raw) => string|null} keyOf forme comparable ; `null` = illisible, ignoré
 * @param {(a, b) => boolean} [same]
 * @returns {{ raw, paths: string[] } | null}
 */
function settle(body, fact, paths, keyOf, same = (a, b) => a === b) {
  const present = paths.filter((p) => text(read(body, p)) !== "");
  const readable = present.map((p) => ({ raw: read(body, p), key: keyOf(read(body, p)) })).filter((v) => v.key !== null);
  if (!readable.length) return null;
  if (readable.some((v) => !same(readable[0].key, v.key))) throw contradiction(fact);
  return { raw: readable[0].raw, paths: present };
}

/* -------------------------------------------------------------------------- */

const AMOUNT = ["amount", "amountSource", "fundsAmount", "value", "money.source.amount"];

const EMAIL = [
  "toEmail",
  "recipientEmail",
  "email",
  "recipientInfo.email",
  "recipientInfo.mail",
  "recipientInfo.recipientEmail",
  "beneficiary.email",
];

const PHONE = [
  "phoneNumber",
  "toPhone",
  "recipientPhone",
  "phone",
  ...["recipientInfo", "beneficiary"].flatMap((o) => ["phoneNumber", "phone", "numero", "recipientPhone"].map((k) => `${o}.${k}`)),
];
/** Sur un encaissement, le numéro est celui du PAYEUR : ces noms désignent la même ligne. */
const PAYER_PHONE = ["fromPhone", "senderPhone"];

const SOURCE_CURRENCY = ["senderCurrencyCode", "currencySource", "fromCurrency", "senderCurrencySymbol", "money.source.currency"];
const TARGET_CURRENCY = ["localCurrencyCode", "currencyTarget", "toCurrency", "localCurrencySymbol", "money.target.currency"];
const TARGET_COUNTRY = ["toCountry", "destinationCountry", "targetCountry", "countryTarget"];
const SOURCE_COUNTRY = ["fromCountry", "sourceCountry"];

const amountKey = (v) => {
  const n = readAmount(v);
  // Illisible ⇒ le validateur du montant refusera ; ici on ne retient pas une valeur au hasard.
  return Number.isFinite(n) ? n : null;
};

const currencyKey = (v) => {
  const iso = normalizeCurrency(v);
  return /^[A-Z]{3}$/.test(iso) && text(v) !== "$" ? iso : null;
};

const OPERATIONS = Object.freeze({
  transfer: "TRANSFER",
  send: "TRANSFER",
  withdraw: "WITHDRAW",
  withdrawal: "WITHDRAW",
  deposit: "DEPOSIT",
  topup: "DEPOSIT",
});
const operationKey = (v) => OPERATIONS[low(v)] || null;

/** Même ligne téléphonique, au format local ou international. */
function samePhone(a, b) {
  if (a === b) return true;
  const [short, long] = [a, b].map((v) => v.replace(/^0+/, "")).sort((x, y) => x.length - y.length);
  return short.length >= 8 && long.endsWith(short);
}

function phoneKeyOf(country) {
  return (v) => {
    const digits = toE164(v, country).digits || text(v).replace(/\D/g, "");
    return digits.length >= 6 ? digits : null;
  };
}

function rewrite(body, settled, value) {
  if (settled) for (const path of settled.paths) write(body, path, value);
}

/** Réécrit le numéro sous TOUS ses noms : après la vérification SMS, il ne doit plus en rester un autre. */
function setPhone(body, value) {
  for (const path of [...PHONE, ...PAYER_PHONE, "recipient"]) {
    if (text(read(body, path)) !== "" && !(path === "recipient" && text(body.recipient).includes("@"))) write(body, path, value);
  }
  body.phoneNumber = value;
}

/** Réécrit l'e-mail du destinataire sous TOUS ses noms : l'adresse masquée reçue ne doit plus rester nulle part. */
function setRecipientEmail(body, value) {
  for (const path of EMAIL) if (text(read(body, path)) !== "") write(body, path, value);
  body.toEmail = value;
}

/**
 * Ramène le corps de `/initiate` à une seule lecture. Modifie `body`.
 * @throws 400 `CONTRADICTORY_FIELDS`
 */
function settleInitiationFacts(body) {
  if (!isObject(body)) return body;

  const funds = low(body.funds);
  const destination = low(body.destination);
  const inbound = destination === "paynoval" && Boolean(funds) && funds !== "paynoval";

  const amount = settle(body, "amount", AMOUNT, amountKey);
  if (amount) {
    const value = amountKey(amount.raw);
    rewrite(body, amount, value);
    body.amount = value;
    body.amountSource = value;
  }

  const email = settle(body, "recipientEmail", EMAIL, (v) => low(v) || null);
  if (email) {
    rewrite(body, email, low(email.raw));
    body.toEmail = low(email.raw);
  }

  // `recipient` porte un numéro pour le mobile money, une adresse ailleurs.
  const phonePaths = [
    ...PHONE,
    ...(inbound ? PAYER_PHONE : []),
    ...(text(body.recipient).includes("@") ? [] : ["recipient"]),
  ];
  const phone = settle(body, "phoneNumber", phonePaths, phoneKeyOf(body.country), samePhone);
  if (phone) {
    rewrite(body, phone, text(phone.raw));
    body.phoneNumber = text(phone.raw);
  }

  for (const [fact, paths] of [
    ["sourceCurrency", SOURCE_CURRENCY],
    ["targetCurrency", TARGET_CURRENCY],
  ]) {
    const currency = settle(body, fact, paths, currencyKey);
    rewrite(body, currency, currency && currencyKey(currency.raw));
  }

  for (const [fact, paths] of [
    ["destinationCountry", TARGET_COUNTRY],
    ["sourceCountry", SOURCE_COUNTRY],
  ]) {
    const country = settle(body, fact, paths, (v) => getCountryKey(v) || low(v) || null);
    rewrite(body, country, country && text(country.raw));
  }

  // Un retrait et un transfert n'ont ni les mêmes plafonds, ni les mêmes contrôles.
  const operation = settle(body, "operation", ["txType", "transactionType", "action"], operationKey);
  if (operation) {
    const type = operationKey(operation.raw);
    body.txType = type;
    if (type !== "TRANSFER") body.action = type.toLowerCase();
  }

  return body;
}

/** Middleware : à poser AVANT toute normalisation et tout contrôle. */
function settleInitiation(req, _res, next) {
  try {
    settleInitiationFacts(req.body);
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { settleInitiationFacts, settleInitiation, setPhone, setRecipientEmail };
