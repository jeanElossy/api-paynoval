"use strict";

/**
 * ============================================================================
 * L'ARRONDI MONÉTAIRE — UNE SEULE DÉFINITION POUR TOUT LE SERVICE
 * ============================================================================
 *
 * ── Le défaut fermé le 2026-09-16 ───────────────────────────────────────────
 *
 * Ce service portait CINQ implémentations de `roundMoney` et SIX listes de
 * devises sans décimale. Ce n'était pas une simple duplication : elles
 * DIVERGEAIENT, de deux façons mesurées.
 *
 * **1. Deux méthodes d'arrondi différentes.**
 *
 *     `pricingEngine`, `feesController`, `pricingSnapshotNormalizer`
 *         → Math.round((n + Number.EPSILON) * p) / p
 *     `shared/helpers`, `config/cancellationFees`
 *         → Number(n.toFixed(2))
 *
 * Sur 1,005 la première rend **1,01**, la seconde **1,00** — parce que 1,005
 * n'existe pas exactement en binaire et que `toFixed` arrondit la valeur
 * réellement stockée (1,00499999…). Le devis et l'écriture comptable pouvaient
 * donc différer d'un centime sur le même montant, chacun ayant « raison ».
 *
 * **2. Des listes de devises différentes.**
 *
 *     moteur / normalisateur / frais    → XOF, XAF, JPY
 *     validation du devis               → XOF, XAF, JPY, KRW, CLP, VND, ISK
 *
 * Un montant en KRW était donc arrondi à deux décimales par le moteur, puis
 * contrôlé avec une tolérance d'UNE UNITÉ par le validateur : deux couches qui
 * ne parlaient pas de la même monnaie.
 *
 * ── Ce qui est retenu, et pourquoi ──────────────────────────────────────────
 *
 * · **La méthode du moteur** (`Math.round` + `Number.EPSILON`), parce que c'est
 *   elle qui FACTURE aujourd'hui : l'aligner sur l'autre aurait changé des prix
 *   sans que personne ne l'ait décidé. L'`EPSILON` corrige le cas où la
 *   multiplication décale la valeur juste sous la moitié.
 * · **La liste la plus complète**, parce qu'une devise oubliée produit un
 *   arrondi à deux décimales sur une monnaie qui n'en a pas — des centimes de
 *   won ou de dong qui n'existent pas.
 *
 * ── Ce que ce module N'EST PAS ──────────────────────────────────────────────
 *
 * Il ne fait pas de PayNoval un système à virgule flottante assumé : les
 * montants persistés restent des `Decimal128`. Il donne la règle d'arrondi
 * unique appliquée AU MOMENT de produire un montant présentable. Passer le
 * chemin du prix en unités mineures entières (le modèle Stripe) reste un
 * chantier à part, et il sera d'autant plus simple qu'il n'y aura qu'un seul
 * endroit à changer.
 *
 * Module **PUR** : aucune dépendance, aucun accès base ni réseau.
 */

/**
 * Devises sans sous-unité. Union de toutes les listes qui coexistaient.
 *
 * ⚠️ Toute devise ajoutée ici change des MONTANTS. Elle se vérifie contre la
 * norme ISO 4217, pas contre une intuition.
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  // Franc CFA — les deux zones.
  "XOF",
  "XAF",
  // Afrique de l'Est et centrale.
  "GNF",
  "RWF",
  "UGX",
  "BIF",
  "KMF",
  // Hors zone franc.
  "JPY",
  "KRW",
  "CLP",
  "VND",
  "ISK",
]);

function normaliserCode(currency) {
  return String(currency || "").trim().toUpperCase();
}

/** Nombre de décimales d'une devise. Inconnue ⇒ 2, le cas majoritaire. */
function decimalsForCurrency(currency) {
  return ZERO_DECIMAL_CURRENCIES.has(normaliserCode(currency)) ? 0 : 2;
}

function currencyHasDecimals(currency) {
  return decimalsForCurrency(currency) === 2;
}

/**
 * Arrondit un montant à la précision de sa devise.
 *
 * Rend 0 sur une entrée illisible — et c'est un choix qui mérite d'être dit :
 * ce module est une FONCTION DE PRÉSENTATION, pas une frontière financière. Le
 * refus d'un montant absent ou illisible appartient aux frontières qui, elles,
 * échouent en fermeture (`utils/montant.js`, `pricingValidation.js`). Les y
 * dupliquer ici ferait lever des endroits qui n'ont pas à décider.
 */
function roundMoney(amount, currency = "CAD") {
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;

  const p = 10 ** decimalsForCurrency(currency);
  return Math.round((n + Number.EPSILON) * p) / p;
}

/**
 * Arrondi VERS LE BAS à l'unité de la devise : pour ce qu'un client reçoit après un
 * change. Au plus proche, 3 F CFA (0,0067 $) devenaient 0,01 $, soit 4,40 F : répété,
 * le client gagnait 47 % (attaque sur banc jetable, 2026-12-30).
 * La tolérance absorbe le flottant : 0,29 × 100 = 28,999999999999996 vaut 29 cents.
 */
function floorMoney(amount, currency = "CAD") {
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;
  const p = 10 ** decimalsForCurrency(currency);
  return Math.floor(n * p + 1e-6) / p;
}

/** Vrai si le montant s'écrit exactement dans la devise (pas de 100,5 F CFA). */
function fitsCurrency(amount, currency) {
  const units = Number(amount) * 10 ** decimalsForCurrency(currency);
  return Number.isFinite(units) && Math.abs(units - Math.round(units)) < 1e-6;
}

/**
 * ============================================================================
 * LE TAUX RÉELLEMENT APPLIQUÉ — DÉDUIT, JAMAIS INVENTÉ
 * ============================================================================
 *
 * ── Le défaut fermé le 2026-09-16 ───────────────────────────────────────────
 *
 * Trois endroits du chemin d'annulation écrivaient `convertedRate || 1` : quand
 * le fournisseur de change rendait un montant converti mais pas de taux
 * lisible, on inscrivait **1 pour 1** dans un champ d'AUDIT.
 *
 * C'est un mensonge doublement gênant. D'abord parce qu'un taux de 1 est
 * plausible — il franchit tous les contrôles de « nombre fini et positif ».
 * Ensuite parce qu'il est ici manifestement FAUX : on venait justement de
 * convertir un montant entre deux devises différentes. La trace affirmait donc
 * le contraire de ce que la ligne d'à côté montrait.
 *
 * ── Pourquoi déduire, plutôt que refuser ────────────────────────────────────
 *
 * La règle B.2 dit qu'une donnée financière illisible arrête l'opération. Mais
 * refuser ici reviendrait à bloquer une ANNULATION, c'est-à-dire à retenir les
 * fonds d'un utilisateur qui demande à les libérer — le mal qu'on cherche à
 * éviter.
 *
 * Or il n'y a pas à choisir entre inventer et refuser : la conversion a réussi,
 * on détient le montant AVANT et le montant APRÈS. Le taux effectif n'est pas
 * une valeur à deviner, c'est un quotient. On l'écrit.
 *
 * @param {number} converti  Montant après conversion.
 * @param {number} base      Montant avant conversion.
 * @param {number} [annonce] Taux rendu par le fournisseur, s'il est lisible.
 * @returns {number|null} le taux, ou `null` si rien ne permet de l'établir.
 */
function tauxEffectif(converti, base, annonce) {
  const t = Number(annonce);
  if (Number.isFinite(t) && t > 0) return t;

  const apres = Number(converti);
  const avant = Number(base);

  if (!Number.isFinite(apres) || !Number.isFinite(avant) || avant <= 0) {
    /**
     * `null` et non 1 : « je ne sais pas » doit rester distinct de « un pour
     * un ». L'appelant décide quoi en faire — mais il ne peut plus le
     * confondre avec un taux réel.
     */
    return null;
  }

  return apres / avant;
}

/**
 * ============================================================================
 * UN TAUX N'EST PAS UN MONTANT — IL NE S'ARRONDIT PAS AU CENTIME
 * ============================================================================
 *
 * ── Le défaut fermé le 2026-09-16 ───────────────────────────────────────────
 *
 * Les deux handlers d'initiation écrivaient `exchangeRate` et
 * `fxRateSourceToTarget` par `dec2(rateUsed)` — l'helper des MONTANTS. Mesuré :
 *
 *     XOF → EUR  0,0015244901…  →  "0.00"
 *     XOF → CAD  0,00221        →  "0.00"
 *     EUR → CAD  1,4823         →  "1.48"
 *
 * Sur le corridor principal, chaque transaction inscrivait donc un taux NUL
 * dans les deux champs que le back-office et l'application lisent en premier.
 * L'argent n'était pas touché (les montants viennent du devis, qui garde le
 * taux exact) ; la pièce consultée en litige, elle, était fausse.
 *
 * ── La règle ────────────────────────────────────────────────────────────────
 *
 * Un taux se conserve à `RATE_DECIMALS` décimales, zéros de queue retirés :
 * dix chiffres significatifs sur un taux de l'ordre de 0,0015, ce que publient
 * les fournisseurs de change. Un taux que cette précision rendrait nul n'est
 * pas écrit : `null`, jamais « 0 » (règle B.2).
 *
 * @param {number} rate
 * @returns {string|null} représentation décimale exacte à écrire, ou `null`.
 */
const RATE_DECIMALS = 12;

function formatRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return null;

  const texte = n.toFixed(RATE_DECIMALS).replace(/\.?0+$/, "");

  return Number(texte) > 0 ? texte : null;
}

module.exports = {
  ZERO_DECIMAL_CURRENCIES,
  RATE_DECIMALS,
  decimalsForCurrency,
  currencyHasDecimals,
  roundMoney,
  floorMoney,
  fitsCurrency,
  tauxEffectif,
  formatRate,
};
