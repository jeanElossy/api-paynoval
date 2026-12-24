"use strict";

const STATES = Object.freeze({
  CREATED: "created",
  PENDING_CONFIRMATION: "pending",
  PENDING_REVIEW: "pending_review",
  PROCESSING: "processing",
  CONFIRMED: "confirmed",
  CANCELLED: "cancelled",
  REFUNDED: "refunded",
  RELAUNCH: "relaunch",
  LOCKED: "locked",
  FAILED: "failed",
});

const ALLOWED = Object.freeze({
  [STATES.CREATED]: [
    STATES.PENDING_CONFIRMATION,
    STATES.CANCELLED,
    STATES.FAILED,
  ],

  [STATES.PENDING_CONFIRMATION]: [
    STATES.CONFIRMED,
    STATES.CANCELLED,
    STATES.LOCKED,
    STATES.PENDING_REVIEW,
    STATES.PROCESSING,
    STATES.FAILED,
  ],

  /**
   * EN REVUE (2026-12-24) : seule la décision de l'équipe en fait sortir vers
   * l'avant, et elle ramène à `pending` — le parcours normal reprend de là.
   * `confirmed` et `processing` y figuraient : le destinataire confirmait un
   * virement que personne n'avait examiné, et un versement partait chez le
   * prestataire pendant la revue.
   */
  [STATES.PENDING_REVIEW]: [
    STATES.PENDING_CONFIRMATION,
    STATES.CANCELLED,
    STATES.FAILED,
  ],

  [STATES.PROCESSING]: [
    STATES.CONFIRMED,
    STATES.FAILED,
  ],

  [STATES.CONFIRMED]: [
    STATES.REFUNDED,
  ],

  [STATES.CANCELLED]: [],

  /**
   * RETIRÉ (2026-12-24) : plus aucune transition n'y mène, rien ne traitait une
   * transaction « relancée ». Les anciennes se ferment, elles ne repartent pas.
   */
  [STATES.RELAUNCH]: [
    STATES.CANCELLED,
    STATES.FAILED,
  ],

  [STATES.LOCKED]: [
    STATES.PENDING_CONFIRMATION,
    STATES.CANCELLED,
  ],

  [STATES.REFUNDED]: [],
  [STATES.FAILED]: [],
});

function normalizeState(v) {
  return String(v || "").trim().toLowerCase();
}

function canTransition(from, to) {
  const current = normalizeState(from);
  const target = normalizeState(to);
  return Array.isArray(ALLOWED[current]) && ALLOWED[current].includes(target);
}

/** Le client lit ce texte : une phrase, jamais « confirmed -> cancelled » (2026-12-24). */
const ALREADY = Object.freeze({
  confirmed: "Ce virement est déjà confirmé.",
  cancelled: "Ce virement est déjà annulé.",
  refunded: "Ce virement est déjà remboursé.",
});

function refusalText(current, target) {
  if (current === target && ALREADY[current]) return ALREADY[current];
  if (current === STATES.CONFIRMED && target === STATES.CANCELLED) {
    return "Ce virement est déjà confirmé : il ne peut plus être annulé.";
  }
  if (ALREADY[current]) return ALREADY[current];
  return "Cette action n'est plus possible : l'état du virement a changé.";
}

function assertTransition(from, to) {
  if (canTransition(from, to)) return;

  const err = new Error(refusalText(normalizeState(from), normalizeState(to)));
  err.status = 400;
  err.code = "TRANSITION_REFUSED";
  // Pour le journal et le diagnostic ; non renvoyé au client.
  err.transition = `${from} -> ${to}`;
  throw err;
}

module.exports = {
  STATES,
  ALLOWED,
  canTransition,
  assertTransition,
};
