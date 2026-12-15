"use strict";

/**
 * ============================================================================
 * RAPPROCHEMENT AVEC MONERAILS — LES RÈGLES (module PUR, 2026-12-15)
 * ============================================================================
 *
 * Quatrième axe de la réconciliation : ce que Monerails a RÉELLEMENT exécuté
 * (relu par l'API, pas un rappel) contre ce que nous avons fait. LECTURE SEULE,
 * comme tout le dossier `reconciliation/` : on SIGNALE, on ne corrige jamais —
 * la reprise des ordres (`monerails/monerailsSync.js`) et le back-office
 * tranchent.
 *
 * Écarts (`type`) :
 *   - `MONERAILS_SUCCESS_NOT_APPLIED` : payé chez Monerails, pas réglé chez nous
 *     (le client a payé / le bénéficiaire a reçu, notre état ne le dit pas) ;
 *     `critical` si nous avons déclaré l'opération ÉCHOUÉE (fonds rendus alors
 *     que l'argent est parti : double sortie) ;
 *   - `MONERAILS_FAILURE_APPLIED` : échoué chez Monerails, réglé chez nous ;
 *   - `MONERAILS_AMOUNT_MISMATCH` : montant ou devise relus ≠ ordre envoyé ;
 *   - `MONERAILS_MISSING_FOR_SETTLED` : réglé chez nous, introuvable chez eux ;
 *   - `MONERAILS_DUPLICATE_ORDERS` : plusieurs ordres pour une référence ;
 *   - `MONERAILS_FLOAT_LOW` : solde Monerails sous le seuil d'alerte.
 *
 * Une relecture indisponible n'est PAS un écart : elle est comptée à part
 * (« non vérifiable »), jamais tenue pour un accord.
 *
 * Aucune donnée personnelle dans une anomalie : identifiants, statuts, montants.
 */

const { expectedProviderLeg } = require("../settlement/settlementIdentity");

const SETTLED = "confirmed";
const FAILED_STATUSES = new Set(["failed", "cancelled", "refunded"]);

function base(tx, extra = {}) {
  return {
    axis: "monerails",
    transactionId: tx?._id ? String(tx._id) : null,
    reference: tx?.reference || null,
    flow: tx?.flow || null,
    txStatus: tx?.status || null,
    providerReference: tx?.providerReference || null,
    ...extra,
  };
}

/**
 * @param {object} tx         transaction mobile money soumise à Monerails
 * @param {object} retrieval  résultat de `monerailsAdapter.retrieve`
 * @returns {null | object}   une anomalie, ou rien
 */
function compareWithMonerails(tx, retrieval) {
  if (!retrieval || retrieval.outcome !== "ok") return null; // non vérifiable, compté à part

  if (retrieval.multiple) {
    return base(tx, { type: "MONERAILS_DUPLICATE_ORDERS", severity: "high", orders: (retrieval.objects || []).length });
  }

  if (!retrieval.found) {
    if (tx.status === SETTLED) {
      return base(tx, { type: "MONERAILS_MISSING_FOR_SETTLED", severity: "critical" });
    }
    return null; // en cours sans ordre : relevé par la reprise, pas par le rapprochement
  }

  const object = retrieval.object || {};

  if (object.canonicalStatus === "completed" && tx.status !== SETTLED) {
    return base(tx, {
      type: "MONERAILS_SUCCESS_NOT_APPLIED",
      severity: FAILED_STATUSES.has(tx.status) ? "critical" : "high",
      monerailsStatus: object.status || null,
      monerailsId: object.id || null,
    });
  }

  if (object.canonicalStatus === "failed" && tx.status === SETTLED) {
    return base(tx, {
      type: "MONERAILS_FAILURE_APPLIED",
      severity: "critical",
      monerailsStatus: object.status || null,
      monerailsId: object.id || null,
    });
  }

  const expected = expectedProviderLeg(tx);
  if (
    expected &&
    expected.amount !== null &&
    object.amount !== undefined &&
    (Number(object.amount) !== expected.amount || String(object.currency || "").toUpperCase() !== expected.currency)
  ) {
    return base(tx, {
      type: "MONERAILS_AMOUNT_MISMATCH",
      severity: "critical",
      expected: { amount: expected.amount, currency: expected.currency },
      monerails: { amount: Number(object.amount), currency: String(object.currency || "").toUpperCase() },
      monerailsId: object.id || null,
    });
  }

  return null;
}

/**
 * Solde Monerails sous le seuil d'alerte (devise par devise, unités majeures).
 * `balances` : `[{ currency, available }]` ; `thresholds` : `{ XOF: 5_000_000 }`.
 */
function assessFloat(balances = [], thresholds = {}) {
  const alerts = [];
  for (const b of balances) {
    const currency = String(b?.currency || "").toUpperCase();
    const threshold = Number(thresholds[currency]);
    const available = Number(b?.available);
    if (!currency || !Number.isFinite(threshold) || threshold <= 0 || !Number.isFinite(available)) continue;
    if (available < threshold) {
      alerts.push({
        axis: "monerails",
        type: "MONERAILS_FLOAT_LOW",
        severity: available <= 0 ? "critical" : "high",
        currency,
        available,
        threshold,
      });
    }
  }
  return alerts;
}

/** Seuils d'alerte : `MONERAILS_FLOAT_ALERT_<DEVISE>` (unités majeures). */
function floatThresholdsFromEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    const m = /^MONERAILS_FLOAT_ALERT_([A-Z]{3})$/.exec(key);
    if (m && Number.isFinite(Number(value)) && Number(value) > 0) out[m[1]] = Number(value);
  }
  return out;
}

module.exports = { compareWithMonerails, assessFloat, floatThresholdsFromEnv };
