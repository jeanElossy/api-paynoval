"use strict";

/**
 * ============================================================================
 * DÉPÔT ET RETRAIT MOBILE MONEY : LE NUMÉRO DU COMPTE, ET LUI SEUL
 * ============================================================================
 *
 * Décision de l'utilisateur du 2026-12-26, qui REMPLACE celle du 2026-11-04 (un
 * dépôt pouvait venir d'un autre numéro) : un dépôt vient du numéro du compte,
 * un retrait y va — le numéro de l'inscription. Un autre numéro, c'est un
 * TRANSFERT. L'argent qui entre est ainsi toujours celui du titulaire.
 *
 * ⚠️ Défaut fermé ce jour-là : rien ne l'empêchait côté serveur. Un retrait
 * n'a ni question de sécurité ni lien SMS (il va « vers soi ») : une session
 * volée pouvait vider le solde vers le numéro du voleur en l'appelant
 * « retrait ». L'application ne décide pas : seul ce contrôle fait foi.
 *
 * Échec en FERMETURE : numéro du compte inconnu ou illisible, numéro de
 * l'opération illisible ⇒ refus, jamais une opération « au mieux ».
 *
 * Seul le numéro PRINCIPAL du compte compte : jamais les numéros mobile money
 * enregistrés (`user.mobiles`), qu'on ajoute en quelques gestes.
 *
 * Module PUR. Testé dans `test/withdrawOwnership.test.js`.
 */

const { toE164 } = require("../../utils/phone");
const { getCountryKey } = require("./handlers/corridorValidation");

/** Clé pays du corridor → ISO, pour lire un numéro local. */
const ISO_BY_COUNTRY_KEY = Object.freeze({
  "cote d'ivoire": "CI",
  mali: "ML",
  "burkina faso": "BF",
  senegal: "SN",
  cameroun: "CM",
  cameroon: "CM",
  benin: "BJ",
  togo: "TG",
});

function isoOf(country) {
  const raw = String(country || "").trim();
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  return ISO_BY_COUNTRY_KEY[getCountryKey(raw)] || "";
}

/** Numéro d'INSCRIPTION du compte, en E.164, ou "". */
function registeredPhoneE164(user = {}) {
  const raw = user.phoneE164 || user.phoneNumber || user.phone || "";
  return toE164(raw, isoOf(user.country)).e164;
}

function refuse(status, code, message) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

const REFUSALS = Object.freeze({
  WITHDRAW: {
    unknown: ["WITHDRAW_OWN_PHONE_UNKNOWN", "Le numéro de votre compte est introuvable : un retrait n'est possible que vers lui."],
    invalid: ["WITHDRAW_PHONE_INVALID", "Numéro de retrait illisible."],
    notOwner: [
      "WITHDRAW_PHONE_NOT_OWNER",
      "Un retrait ne peut aller que vers le numéro de votre compte. Pour envoyer à un autre numéro, faites un transfert.",
    ],
  },
  DEPOSIT: {
    unknown: ["DEPOSIT_OWN_PHONE_UNKNOWN", "Le numéro de votre compte est introuvable : un dépôt n'est possible que depuis lui."],
    invalid: ["DEPOSIT_PHONE_INVALID", "Numéro de dépôt illisible."],
    notOwner: ["DEPOSIT_PHONE_NOT_OWNER", "Un dépôt ne peut venir que du numéro de votre compte."],
  },
});

/**
 * Rend le numéro du compte en E.164, ou lève. LA règle, unique : le garde de la
 * route, l'initiation et la vérification par code appellent celle-ci.
 *
 * @param {object} p
 * @param {"DEPOSIT"|"WITHDRAW"} p.operationType
 * @param {string} p.phone     numéro mobile money de l'opération
 * @param {string} [p.country] pays du numéro, pour lire une écriture locale
 * @param {object} p.user      profil du titulaire
 */
function assertOwnPhone({ operationType, phone, country, user = {} }) {
  const wording = REFUSALS[operationType];
  if (!wording) throw new TypeError(`Opération sans règle de numéro : ${operationType}`);

  const own = registeredPhoneE164(user);
  if (!own) throw refuse(403, ...wording.unknown);

  const target = toE164(phone, isoOf(country) || isoOf(user.country)).e164;
  if (!target) throw refuse(400, ...wording.invalid);
  if (target !== own) throw refuse(403, ...wording.notOwner);

  return own;
}

/**
 * Lève si un RETRAIT mobile money ne va pas vers le numéro du compte. Ne fait
 * rien pour un transfert vers un tiers ou un retrait carte (la carte d'un
 * retrait est une carte ENREGISTRÉE du compte, référencée par son identifiant).
 */
function assertWithdrawalToOwnPhone({ operationType, isMobileMoneyPayout, recipientPhone, payoutCountry, user }) {
  if (String(operationType || "").toUpperCase() !== "WITHDRAW") return;
  if (!isMobileMoneyPayout) return;

  assertOwnPhone({ operationType: "WITHDRAW", phone: recipientPhone, country: payoutCountry, user });
}

/** Lève si un DÉPÔT mobile money ne vient pas du numéro du compte. Carte et Interac : non concernés. */
function assertDepositFromOwnPhone({ isMobileMoneyCollection, payerPhone, payerCountry, user }) {
  if (!isMobileMoneyCollection) return;

  assertOwnPhone({ operationType: "DEPOSIT", phone: payerPhone, country: payerCountry, user });
}

module.exports = { assertDepositFromOwnPhone, assertOwnPhone, assertWithdrawalToOwnPhone, registeredPhoneE164, isoOf };
