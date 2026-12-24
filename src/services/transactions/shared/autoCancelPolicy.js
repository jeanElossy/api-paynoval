// File: src/services/transactions/shared/autoCancelPolicy.js
"use strict";

/**
 * ÉCHÉANCE D'UNE TRANSACTION QUE PERSONNE NE TERMINE — une seule politique.
 *
 * Trois copies de ces fonctions existaient (ici et dans les deux initiations),
 * avec trois listes de statuts différentes. La liste vient désormais de la
 * machine à états : on n'annule que ce qu'elle permet d'annuler.
 *
 * ⚠️ `processing` N'EN FAIT PAS PARTIE (2026-12-24). L'ordre est chez le
 * prestataire : rendre la réserve pendant qu'il paie, c'est payer deux fois.
 * Son issue vient du prestataire (rappel, relecture), jamais du calendrier.
 *
 * `locked` en fait partie : une transaction bloquée après trop de mauvaises
 * réponses gardait l'argent de l'expéditeur réservé sans fin.
 */
const { canTransition } = require("../../transactionStateMachine");

const DEFAULT_AUTO_CANCEL_DAYS = 7;

const AUTO_CANCELLABLE_STATUSES = Object.freeze(["created", "pending", "pending_review", "locked", "relaunch"]);

/** Dépôts : le client peut ne jamais payer. Sans argent réservé, rien à rendre. */
const INBOUND_FLOWS = Object.freeze([
  "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  "CARD_TOPUP_TO_PAYNOVAL",
  "INTERAC_COLLECTION_TO_PAYNOVAL",
]);

function normalizeStatus(status) {
  return String(status || "")
    .trim()
    .replace(/\s+/g, "_")
    .toLowerCase();
}

function getAutoCancelAfterDays() {
  const raw = Number(process.env.TX_AUTO_CANCEL_AFTER_DAYS || DEFAULT_AUTO_CANCEL_DAYS);

  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_AUTO_CANCEL_DAYS;

  return Math.max(1, Math.floor(raw));
}

function buildAutoCancelAt(fromDate = new Date()) {
  const base = fromDate instanceof Date ? fromDate : new Date();

  return new Date(base.getTime() + getAutoCancelAfterDays() * 24 * 60 * 60 * 1000);
}

function isAutoCancellableStatus(status) {
  const current = normalizeStatus(status);
  return AUTO_CANCELLABLE_STATUSES.includes(current) && canTransition(current, "cancelled");
}

/**
 * Un dépôt que le prestataire n'a jamais reçu (ou un dépôt de simulation) n'aura
 * aucune nouvelle : à l'échéance, il ÉCHOUE. Un dépôt réel remis au prestataire
 * attend sa réponse — le client a peut-être payé.
 */
function isUnpaidInbound(tx = {}) {
  if (normalizeStatus(tx.status) !== "processing") return false;
  if (!INBOUND_FLOWS.includes(String(tx.flow || ""))) return false;
  if (tx.mode === "sandbox") return true;

  const execution = tx.metadata?.execution || {};
  return !execution.submittedAt && execution.inFlight !== true;
}

/** Statut final posé à l'échéance, ou `null` si la transaction doit rester ouverte. */
function expiryStatusFor(tx = {}) {
  if (tx.autoCancelledAt || tx.fundsCaptured === true || tx.beneficiaryCredited === true) return null;
  if (isAutoCancellableStatus(tx.status)) return "cancelled";
  if (isUnpaidInbound(tx) && canTransition("processing", "failed")) return "failed";
  return null;
}

/** Les champs d'échéance d'une transaction neuve : toutes en portent une. */
function buildAutoCancelFields() {
  return {
    autoCancelAt: buildAutoCancelAt(),
    autoCancelledAt: null,
    autoCancelReason: "",
    autoCancelLockAt: null,
    autoCancelWorkerId: "",
    lastAutoCancelError: "",
  };
}

function getAutoCancelReason() {
  return `Transaction annulée automatiquement après ${String(getAutoCancelAfterDays()).padStart(
    2,
    "0"
  )} jours sans validation.`;
}

module.exports = {
  AUTO_CANCELLABLE_STATUSES,
  INBOUND_FLOWS,
  normalizeStatus,
  getAutoCancelAfterDays,
  buildAutoCancelAt,
  buildAutoCancelFields,
  isAutoCancellableStatus,
  expiryStatusFor,
  getAutoCancelReason,
};
