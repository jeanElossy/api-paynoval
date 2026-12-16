"use strict";

/**
 * ============================================================================
 * IDENTITÉ DU DESTINATAIRE À LA RÉCLAMATION — RÈGLES PURES (2026-12-15)
 * ============================================================================
 *
 * Décision de l'utilisateur du 2026-12-15 (pratique de Western Union : une
 * identité PROUVÉE avant de verser, et de Wise : le nom vérifié doit être celui
 * du bénéficiaire annoncé) : le destinataire d'un transfert vers un tiers
 * prouve son identité par pièce + selfie (Sumsub) quand
 *   - c'est le PREMIER envoi de l'expéditeur vers ce numéro, ou
 *   - le montant débité atteint 200 000 F CFA (XOF, XAF) ou 400 $ CA.
 * Devise sans seuil décidé ⇒ vérification EXIGÉE (fermeture, jamais « exempté »).
 *
 * Ordre : code SMS + réponse de sécurité (preuves existantes) → identité →
 * versement. Sumsub fournit le signal (pièce authentique, visage vivant, nom lu
 * sur la pièce) ; PayNoval décide : seul un résultat VALIDÉ dont le nom lu
 * correspond au nom annoncé par l'expéditeur libère l'argent.
 */

const IDENTITY_THRESHOLDS = Object.freeze({ XOF: 200000, XAF: 200000, CAD: 400 });

/** Fenêtre entre les preuves (code + réponse) et l'ouverture de la vérification. */
const IDENTITY_PROOF_WINDOW_MS = 30 * 60 * 1000;

const IDENTITY_STATUSES = Object.freeze({
  NOT_REQUIRED: "not_required",
  REQUIRED: "required",
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  REVIEW: "review",
});

/** La vérification est-elle exigée pour ce transfert ? */
function identityRequirement({ amount, currency, firstTransfer }) {
  if (firstTransfer === true) return { required: true, reason: "FIRST_TRANSFER" };

  const threshold = IDENTITY_THRESHOLDS[String(currency || "").trim().toUpperCase()];
  // Montant absent ⇒ illisible (`Number(null)` vaut 0 : il passerait pour « sous le seuil »).
  const value = amount === null || amount === undefined || String(amount).trim() === "" ? NaN : Number(amount);
  if (threshold === undefined || !Number.isFinite(value) || value < 0) return { required: true, reason: "AMOUNT_UNREADABLE" };
  if (value >= threshold) return { required: true, reason: "AMOUNT_THRESHOLD" };
  return { required: false, reason: null };
}

/** Mots d'un nom : minuscules, sans accents, lettres seulement, ≥ 2 lettres. */
function nameTokens(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .split(" ")
    .filter((t) => t.length >= 2);
}

/**
 * Le nom LU sur la pièce correspond-il au nom ANNONCÉ par l'expéditeur ?
 * Ordre indifférent, accents et casse ignorés ; au moins deux mots en commun
 * (un seul si l'expéditeur n'en a donné qu'un). Pas de correspondance « floue »
 * qui laisserait passer un autre bénéficiaire : un doute part en revue.
 */
function namesMatch(expected, documentNames = []) {
  const want = [...new Set(nameTokens(expected))];
  const have = new Set(documentNames.flatMap((n) => nameTokens(n)));
  if (!want.length || !have.size) return false;
  const common = want.filter((t) => have.has(t)).length;
  return common >= Math.min(2, want.length);
}

/** Noms lus sur la pièce (`info` du demandeur Sumsub). */
function documentNamesOf(applicant = {}) {
  const info = applicant?.info || {};
  return [
    [info.firstName, info.middleName, info.lastName].filter(Boolean).join(" "),
    [info.firstNameEn, info.middleNameEn, info.lastNameEn].filter(Boolean).join(" "),
  ].filter((s) => s.trim());
}

/**
 * Décision à partir de l'état RELU et de la correspondance des noms.
 * @returns {"approved"|"rejected"|"review"|"pending"}
 */
function identityDecision({ status = {}, nameMatches = null }) {
  const reviewStatus = String(status?.reviewStatus || "").toLowerCase();
  const answer = String(status?.reviewResult?.reviewAnswer || "").toUpperCase();
  const rejectType = String(status?.reviewResult?.reviewRejectType || "").toUpperCase();

  if (reviewStatus === "onhold") return IDENTITY_STATUSES.REVIEW;
  if (reviewStatus !== "completed") return IDENTITY_STATUSES.PENDING;
  if (answer === "RED") return rejectType === "RETRY" ? IDENTITY_STATUSES.PENDING : IDENTITY_STATUSES.REJECTED;
  if (answer === "GREEN") return nameMatches === true ? IDENTITY_STATUSES.APPROVED : IDENTITY_STATUSES.REVIEW;
  return IDENTITY_STATUSES.REVIEW;
}

/** Prénom / nom annoncés, pour le contrôle croisé côté Sumsub (`fixedInfo`). */
function fixedInfoFor(expectedName) {
  const words = String(expectedName || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  if (words.length === 1) return { firstName: words[0] };
  return { firstName: words.slice(0, -1).join(" "), lastName: words[words.length - 1] };
}

module.exports = {
  IDENTITY_THRESHOLDS,
  IDENTITY_PROOF_WINDOW_MS,
  IDENTITY_STATUSES,
  identityRequirement,
  nameTokens,
  namesMatch,
  documentNamesOf,
  identityDecision,
  fixedInfoFor,
};
