"use strict";

/**
 * JOURNAL D'AUDIT NON ÉCRIT : VISIBLE, JAMAIS AVALÉ (invariant A.4, règle B.1).
 *
 * L'écriture du journal d'audit (`logTransaction`) est postée APRÈS le
 * mouvement d'argent : la faire échouer rendrait une erreur pour une
 * opération acquise. Mais un `.catch(() => {})` nu rendait son absence
 * indiscernable de sa présence — personne n'aurait su qu'il manquait. Même
 * traitement que dans `initiateInternal` / `initiateExternalTransactions`
 * (corrigés le 2026-09-03 / 2026-09-23) ; les annulations (manuelle, par le
 * client, automatique) gardaient le défaut jusqu'au 2026-12-12.
 *
 * Usage : `logTransaction(entry).catch(auditLogLost({ scope, tx }))`.
 * Rien de sensible n'est journalisé : identifiants et référence seulement.
 */
const logger = require("../../../logger");

function auditLogLost({ scope, tx, transactionId, reference } = {}) {
  return (err) => {
    logger?.error?.(`[${scope || "TX-CORE"}] écriture du journal d'audit ÉCHOUÉE`, {
      marqueur: "AUDIT_LOG_LOST",
      transactionId: String(transactionId || tx?._id || "") || null,
      reference: reference || tx?.reference || null,
      message: err?.message || String(err),
      consequence: "mouvement d'argent sans entrée au journal d'audit (invariant A.4)",
    });
  };
}

module.exports = { auditLogLost };
