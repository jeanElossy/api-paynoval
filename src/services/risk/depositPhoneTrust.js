"use strict";

/**
 * ============================================================================
 * CONFIANCE D'UN NUMÉRO DE DÉPÔT — LA DÉCISION, CÔTÉ MOTEUR
 * ============================================================================
 *
 * ── La règle (décision de l'utilisateur du 2026-12-26) ──────────────────────
 *
 * Un dépôt mobile money vient du NUMÉRO DU COMPTE et un retrait y va. Tout autre
 * numéro est refusé, même prouvé par un code SMS : avant ce jour, un code
 * suffisait à déposer depuis le téléphone d'un proche. Un autre numéro, c'est un
 * transfert.
 *
 * La règle elle-même vit dans `transactions/withdrawOwnership.js`, que
 * l'initiation applique une seconde fois sur le profil relu en base. Ce module
 * décide seulement QUELLES opérations elle concerne, avant le contrôleur.
 *
 * Refus : `DEPOSIT_PHONE_NOT_OWNER`, `WITHDRAW_PHONE_NOT_OWNER`, numéro illisible
 * (`…_PHONE_INVALID`) ou numéro du compte introuvable (`…_OWN_PHONE_UNKNOWN`).
 */

const { resoudreTypeExterne } = require("../transactions/shared/externalTxType");
const { assertOwnPhone } = require("../transactions/withdrawOwnership");

function refus(message, code, statut, extra = {}) {
  return Object.assign(new Error(message), { code, statut, ...extra });
}

/**
 * ⚠️ LE CONTRÔLE NE DOIT PAS POUVOIR ÊTRE CONTOURNÉ PAR UNE ORTHOGRAPHE.
 *
 * Le rail « mobile money » s'écrit de six façons dans le dépôt : `mobilemoney`,
 * `mobile_money`, `mobile-money`, `momo`, et les quatre noms d'opérateurs
 * (`wave`, `orange`, `mtn`, `moov`) qui en sont des PRESTATAIRES. L'application
 * mobile envoie `mobile_money` avec un tiret bas (`montant.js:303`).
 *
 * Une comparaison stricte à `"mobilemoney"` ferait que `concerneCeControle`
 * rendrait `false` sur un vrai encaissement mobile money : le contrôle ne
 * s'appliquerait pas, et l'encaissement passerait SANS vérification du numéro.
 *
 * C'est la pire forme d'échec possible — le contrôle ne se plaint pas, il ne
 * s'exécute simplement jamais. On normalise donc ICI, au plus près de la
 * décision, plutôt que de faire confiance à ce qu'un appelant a normalisé en
 * amont.
 */
const ALIAS_MOBILEMONEY = Object.freeze([
  "mobilemoney",
  "mobile_money",
  "mobile-money",
  "momo",
  "wave",
  "orange",
  "mtn",
  "moov",
]);

const ALIAS_PAYNOVAL = Object.freeze(["paynoval", "wallet", "balance"]);

function railNormalise(v) {
  const s = String(v || "").toLowerCase().trim();
  if (ALIAS_MOBILEMONEY.includes(s)) return "mobilemoney";
  if (ALIAS_PAYNOVAL.includes(s)) return "paynoval";
  return s;
}

/**
 * Les opérations dont le numéro mobile money doit appartenir au TITULAIRE.
 *
 *   DÉPÔT    mobile money → PayNoval : on ENCAISSE sur ce numéro. Un autre que
 *            le sien prélèverait le portefeuille de quelqu'un d'autre.
 *   RETRAIT  PayNoval → mobile money (2026-10-08) : un retrait va vers SON
 *            propre numéro — c'est ce qui le distingue d'un transfert (barème,
 *            plafonds, et depuis ce jour aucune question de sécurité :
 *            `exigeQuestionDeSecurite`). Sans cette preuve, déclarer
 *            « retrait » suffirait à envoyer vers un tiers sans question et au
 *            barème du retrait. Vers un tiers, c'est un TRANSFERT.
 *
 * Le type se lit sur `action` ET sur `txType` (`resoudreTypeExterne`) : l'un
 * ou l'autre suffit à déclencher le contrôle. Ne regarder que `action`
 * laissait passer un appelant qui ne déclarait que `txType: "DEPOSIT"`.
 */
function concerneCeControle(charge = {}) {
  const action = String(charge.action || "").toLowerCase().trim();
  const type = resoudreTypeExterne(charge);
  const funds = railNormalise(charge.funds);
  const destination = railNormalise(charge.destination);

  const depot = action === "deposit" || type === "DEPOSIT";
  const retrait = action === "withdraw" || type === "WITHDRAW";

  if (depot && funds === "mobilemoney" && destination === "paynoval") return true;
  if (retrait && funds === "paynoval" && destination === "mobilemoney") return true;

  return false;
}

/**
 * Applique le contrôle. Rend le numéro NORMALISÉ que l'appelant doit utiliser —
 * pas un booléen.
 *
 * ⚠️ RENDRE LE NUMÉRO EST DÉLIBÉRÉ. Le bord réécrivait `req.body.phoneNumber`
 * en E.164 après contrôle. Si l'appelant conservait la forme brute, on
 * vérifiait `+2250700000000` et on encaissait sur `0700000000` : le contrôle
 * portait sur un numéro, l'opération sur un autre.
 */
async function enforceDepositPhoneTrust({ userId, user, body }) {
  if (!userId) {
    throw refus("Non autorisé (utilisateur manquant).", "UNAUTHENTICATED", 401);
  }

  const charge = body || {};

  if (!concerneCeControle(charge)) {
    return { applique: false, phoneE164: "" };
  }

  const type = resoudreTypeExterne(charge);
  const retrait = type ? type === "WITHDRAW" : String(charge.action || "").toLowerCase().trim() === "withdraw";

  const phoneE164 = assertOwnPhone({
    operationType: retrait ? "WITHDRAW" : "DEPOSIT",
    phone: charge.phoneNumber || charge.toPhone || charge.phone || "",
    country: charge.country || user?.country || user?.selectedCountry || "",
    user: { ...user, country: user?.country || user?.selectedCountry || charge.country || "" },
  });

  return { applique: true, phoneE164, motif: "numero-du-titulaire" };
}

module.exports = {
  ALIAS_MOBILEMONEY,
  railNormalise,
  concerneCeControle,
  enforceDepositPhoneTrust,
};
