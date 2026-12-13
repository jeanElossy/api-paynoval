"use strict";

/**
 * ============================================================================
 * « AUCUN COMPTE POUR CE NUMÉRO » BLOQUE L'ENVOI — TENU CÔTÉ SERVEUR (2026-12-13)
 * ============================================================================
 *
 * Décision de l'utilisateur du 2026-12-13 : quand l'opérateur répond
 * FORMELLEMENT « aucun compte pour ce numéro », le transfert vers ce mobile
 * money est refusé AVANT toute réserve et avant la création du lien de
 * réclamation. L'écran garde le bouton inactif, mais c'est ici que la règle
 * tient : une application modifiée ne peut pas passer outre.
 *
 * Ce qui refuse, et SEULEMENT cela :
 *   `{ verified: false, reason: "NOT_FOUND" }` — réponse que
 *   `recipientNameRules.toVerifyResponse` ne produit que sur un
 *   `supported: true` + `outcome: "NOT_FOUND"` explicite de l'adaptateur.
 *
 * Ce qui NE refuse PAS — l'envoi continue par le lien, comme avant :
 *   - UNSUPPORTED : opérateur non contracté (la production aujourd'hui) ;
 *   - UNAVAILABLE : service de l'opérateur indisponible, nom inexploitable ;
 *   - une panne ou une erreur de la consultation (journalisée : compte + code).
 * Un nom non vérifiable n'est pas un compte absent : le lien de réclamation
 * (code SMS + réponse) reste la protection, inchangée.
 *
 * Périmètre : TRANSFER vers un mobile money. Ni le RETRAIT vers soi (toujours
 * vers le numéro du compte, décision du 2026-11-04), ni la carte (jamais
 * vérifiable).
 *
 * Même service que la route `POST /api/v1/payout-recipients/verify`
 * (`recipientVerificationService`) : même aiguillage réel / simulation, même
 * verdict, aucune seconde implémentation de la consultation. En simulation,
 * le scénario `invalid_destination` est LU sans être consommé
 * (`peekScenario`) : il donne « introuvable », et l'initiation est refusée.
 *
 * Journal : l'identifiant du compte et un code, jamais le numéro ni le nom
 * (règle B.4), jamais le message d'une erreur d'adaptateur (il pourrait citer
 * le numéro).
 *
 * Aucune base, aucun argent : ce module décide seulement s'il faut refuser.
 * Testé par `test/recipientNameCheckRules.test.js`.
 */

const createError = require("http-errors");

const { resolveUserMode } = require("../../utils/accountMode");
const { VERIFY_REASONS, normalizeVerifyInput } = require("./recipientNameRules");
const ticketRules = require("./verificationTicket");

const RECIPIENT_ACCOUNT_NOT_FOUND = "RECIPIENT_ACCOUNT_NOT_FOUND";

/** Message FIXE : il ne cite ni le numéro ni l'opérateur reçus. */
const RECIPIENT_ACCOUNT_NOT_FOUND_MESSAGE =
  "Aucun compte mobile money n'existe pour ce numéro chez cet opérateur. Vérifiez le numéro et l'opérateur du destinataire.";

/** Issues rendues (journal, tests) — jamais renvoyées au client. */
const GATE_OUTCOMES = Object.freeze({
  NOT_APPLICABLE: "NOT_APPLICABLE",
  LOOKUP_ERROR: "LOOKUP_ERROR",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  QUOTA_ERROR: "QUOTA_ERROR",
});

function defaultConsumeQuota(userId) {
  return require("./recipientVerifyQuota").consumeRecipientVerifyQuota(userId);
}

const NOT_VERIFIED_CONSEQUENCE = "nom non vérifié : le transfert continue par le lien de réclamation";

/**
 * Le ticket de la vérification montrée à l'expéditeur, s'il vaut pour CETTE
 * initiation (même compte, même opérateur canonique, même numéro, non expiré,
 * signature exacte). Sinon `null` — et la raison est journalisée.
 */
function readInitiationTicket({ ticket, userId, provider, phoneE164, ticketKey, now, log }) {
  if (ticket === undefined || ticket === null || ticket === "") return null;

  let canonical = null;
  try {
    canonical = normalizeVerifyInput({ rail: "mobilemoney", provider, phone: phoneE164 });
  } catch {
    canonical = null;
  }

  const read = canonical
    ? ticketRules.readTicket({
        key: ticketKey === undefined ? ticketRules.processTicketKey() : ticketKey,
        ticket,
        userId,
        rail: canonical.rail,
        provider: canonical.provider,
        phoneE164: canonical.phoneE164,
        now,
      })
    : { valid: false, reason: ticketRules.TICKET_REJECTIONS.MISMATCH };

  if (!read.valid) {
    // Le compte et la raison, jamais le ticket, le numéro ni le nom (règle B.4).
    log.info("[recipient-gate] ticket de vérification non retenu : nouvelle consultation", {
      userId,
      code: read.reason,
    });
    return null;
  }

  return read.outcome;
}

function defaultVerify(args) {
  return require("./recipientVerificationService").verifyPayoutRecipient(args);
}

/**
 * Le contrôle s'applique-t-il ? TRANSFER vers un mobile money, rien d'autre.
 * Pur. Un type absent ou inconnu n'ouvre PAS le contrôle : ce n'est pas lui
 * qui décide du type (refusé plus tôt par `typeOperationPourSens`).
 */
function isRecipientAccountCheckRequired({ operationType, isMobileMoneyPayout } = {}) {
  return (
    isMobileMoneyPayout === true &&
    String(operationType || "").trim().toUpperCase() === "TRANSFER"
  );
}

/** Code journalisé d'une consultation en échec : un code, jamais le message. */
function lookupErrorCode(err) {
  if (typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(err.code)) {
    return err.code;
  }

  const status = Number(err?.status || err?.statusCode);
  return Number.isInteger(status) ? `HTTP_${status}` : GATE_OUTCOMES.LOOKUP_ERROR;
}

/**
 * Refuse le transfert si, et seulement si, l'opérateur dit formellement
 * qu'aucun compte n'existe pour ce numéro.
 *
 * @param {object}  p
 * @param {string}  p.operationType        type déclaré ET contrôlé (`TRANSFER` | `WITHDRAW`)
 * @param {boolean} p.isMobileMoneyPayout  flux `PAYNOVAL_TO_MOBILEMONEY_PAYOUT`
 * @param {object}  p.senderUser           profil de l'expéditeur relu dans la base Users
 * @param {string}  p.provider             opérateur résolu, celui que le versement appellera
 * @param {string}  p.phoneE164            numéro du destinataire (celui qui recevra le lien)
 * @param {Function} [p.verify]            injection (tests)
 * @param {object}  [p.logger]             injection (tests)
 * @returns {Promise<{ checked: boolean, outcome: string }>}
 * @throws 422 `RECIPIENT_ACCOUNT_NOT_FOUND` — et aucune autre erreur
 */
async function assertRecipientAccountExists({
  operationType,
  isMobileMoneyPayout,
  senderUser,
  provider,
  phoneE164,
  ticket = undefined,
  verify = defaultVerify,
  consumeQuota = defaultConsumeQuota,
  ticketKey = undefined,
  now = Date.now(),
  logger = null,
} = {}) {
  if (!isRecipientAccountCheckRequired({ operationType, isMobileMoneyPayout })) {
    return { checked: false, outcome: GATE_OUTCOMES.NOT_APPLICABLE };
  }

  const log = logger || require("../../utils/logger");
  const userId = String(senderUser?._id || senderUser?.id || "");

  /**
   * 1. LE TICKET (2026-12-13, modèle « vérification du bénéficiaire ») : le
   *    résultat montré à l'expéditeur, signé par Tx-Core, s'applique tel quel
   *    — aucun second appel à l'opérateur, aucun délai à l'envoi.
   */
  const ticketOutcome = readInitiationTicket({ ticket, userId, provider, phoneE164, ticketKey, now, log });

  if (ticketOutcome === ticketRules.TICKET_OUTCOMES.NOT_FOUND) {
    log.warn("[recipient-gate] transfert refusé : aucun compte pour ce numéro", {
      userId,
      code: RECIPIENT_ACCOUNT_NOT_FOUND,
      source: "ticket",
    });
    throw createError(422, RECIPIENT_ACCOUNT_NOT_FOUND_MESSAGE, {
      code: RECIPIENT_ACCOUNT_NOT_FOUND,
    });
  }

  if (ticketOutcome) {
    return {
      checked: true,
      outcome: ticketOutcome === ticketRules.TICKET_OUTCOMES.FOUND ? "VERIFIED" : ticketOutcome,
      source: "ticket",
    };
  }

  /**
   * 2. SANS TICKET VALABLE (ancienne app, ticket expiré, autre numéro) : la
   *    consultation est faite ici, et DÉCOMPTÉE dans le même plafond que la
   *    route (20 / heure / compte) — elle y échappait. Plafond atteint ou
   *    compteur illisible : pas de consultation (aucune énumération possible
   *    par ce chemin), le transfert garde la protection du lien. Journalisé.
   */
  let quota;
  try {
    quota = await consumeQuota(userId);
  } catch (err) {
    log.warn("[recipient-gate] plafond de consultations illisible : pas de consultation", {
      userId,
      code: lookupErrorCode(err),
      consequence: NOT_VERIFIED_CONSEQUENCE,
    });
    return { checked: false, outcome: GATE_OUTCOMES.QUOTA_ERROR };
  }

  if (quota?.allowed !== true) {
    log.warn("[recipient-gate] plafond de consultations atteint : pas de consultation", {
      userId,
      code: "RECIPIENT_VERIFY_RATE_LIMITED",
      consequence: NOT_VERIFIED_CONSEQUENCE,
    });
    return { checked: false, outcome: GATE_OUTCOMES.QUOTA_EXCEEDED };
  }

  let response;

  try {
    // Mode RELU en base, comme celui que la transaction portera : un compte de
    // simulation interroge l'opérateur fictif, un compte live le vrai.
    const user = { _id: senderUser?._id || senderUser?.id, mode: resolveUserMode(senderUser) };

    response = await verify({
      user,
      body: { rail: "mobilemoney", provider, phone: phoneE164 },
      context: "initiate",
      logger: log,
    });
  } catch (err) {
    /*
     * Décision de l'utilisateur : une consultation qui échoue ne bloque PAS.
     * Ce n'est pas masquer (règle B.1) : l'échec est journalisé, avec sa
     * conséquence, et le transfert garde la protection du lien.
     */
    log.warn("[recipient-gate] consultation du nom en échec", {
      userId,
      code: lookupErrorCode(err),
      consequence: NOT_VERIFIED_CONSEQUENCE,
    });
    return { checked: false, outcome: GATE_OUTCOMES.LOOKUP_ERROR };
  }

  if (response?.verified === false && response.reason === VERIFY_REASONS.NOT_FOUND) {
    log.warn("[recipient-gate] transfert refusé : aucun compte pour ce numéro", {
      userId,
      code: RECIPIENT_ACCOUNT_NOT_FOUND,
    });
    throw createError(422, RECIPIENT_ACCOUNT_NOT_FOUND_MESSAGE, {
      code: RECIPIENT_ACCOUNT_NOT_FOUND,
    });
  }

  return {
    checked: true,
    outcome: response?.verified === true ? "VERIFIED" : response?.reason || VERIFY_REASONS.UNAVAILABLE,
  };
}

module.exports = {
  RECIPIENT_ACCOUNT_NOT_FOUND,
  RECIPIENT_ACCOUNT_NOT_FOUND_MESSAGE,
  GATE_OUTCOMES,
  isRecipientAccountCheckRequired,
  lookupErrorCode,
  assertRecipientAccountExists,
};
