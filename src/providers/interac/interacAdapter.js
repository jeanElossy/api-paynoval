"use strict";

/**
 * ============================================================================
 * ADAPTATEUR INTERAC (Virement Interac) — RÉEL : EN ATTENTE DE SPÉCIFICATION
 * ============================================================================
 *
 * PayNoval est sous contrat avec Interac et s'y branche en direct (décision de
 * l'utilisateur, 2026-12-13). La spécification d'API (point d'accès,
 * authentification, signature des rappels, statuts) n'est pas encore fournie.
 *
 * Règle : AUCUN appel réel n'est inventé. Cet adaptateur expose l'interface
 * commune des adaptateurs (`collect`, `payout`, `retrieve`, `parseWebhook`,
 * `lookupAccountName`, `mapStatus`) ; chaque opération RÉELLE refuse en 503
 * (`INTERAC_NOT_INTEGRATED`, message public neutre). La SIMULATION
 * (`providers/sandbox/sandboxAdapters.js`) emprunte son nom et ses statuts :
 * les comptes de démonstration exercent tout le parcours dès aujourd'hui.
 *
 * Le jour de la spécification : remplacer le corps des opérations ci-dessous,
 * sans toucher au moteur (invariant 9 : le prestataire derrière un adaptateur).
 */

const { ProviderConfigError } = require("../providerMode");

const PROVIDER = "interac";

/** Statut prestataire → statut normalisé de PayNoval. Inconnu ⇒ en cours. */
function mapStatus(status) {
  const s = String(status || "").trim().toUpperCase();
  if (["COMPLETED", "SUCCEEDED", "DEPOSITED", "SETTLED"].includes(s)) return "completed";
  if (["FAILED", "DECLINED", "REJECTED", "RETURNED"].includes(s)) return "failed";
  if (["CANCELLED", "CANCELED", "EXPIRED"].includes(s)) return "cancelled";
  if (["PENDING", "REQUESTED", "SENT", "AVAILABLE"].includes(s)) return "pending";
  return "processing";
}

function notIntegrated(operation) {
  return new ProviderConfigError(`Interac non intégré (${operation}) : spécification d'API à brancher.`, {
    provider: PROVIDER,
    envPrefix: "INTERAC",
    code: "INTERAC_NOT_INTEGRATED",
  });
}

/** État du rail réel pour le rapport de démarrage. PUR. */
function describeInterac() {
  return { ready: false, reason: "spécification d'API Interac non branchée : rail réel fermé, simulation seule" };
}

module.exports = Object.freeze({
  provider: PROVIDER,
  mapStatus,
  describeInterac,
  async collect() {
    throw notIntegrated("collect");
  },
  async payout() {
    throw notIntegrated("payout");
  },
  async retrieve() {
    // Relecture impossible ⇒ « inconnu », jamais un faux « introuvable ».
    return { outcome: "uncertain", code: "INTERAC_NOT_INTEGRATED" };
  },
  async parseWebhook() {
    throw notIntegrated("webhook");
  },
  async lookupAccountName() {
    return { supported: false };
  },
});
