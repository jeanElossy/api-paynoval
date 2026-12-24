"use strict";

/**
 * IMPORT INTERNE — RETIRÉ (2026-12-24).
 *
 * Cette route créait une transaction « confirmée » sans aucune écriture au
 * grand livre, et prenait tout statut inconnu pour une réussite. Son seul
 * appelant possible (`services/txCoreMirror.js` du backend) n'est utilisé nulle
 * part : Tx-Core est la source des transactions (invariant 12), il n'en importe
 * pas. L'adresse répond 410 pour qu'un appelant oublié se voie.
 */
exports.importTransaction = (_req, res) =>
  res.status(410).json({
    success: false,
    code: "TRANSACTION_IMPORT_RETIRED",
    error: "L'import de transactions est retiré : une transaction naît dans Tx-Core.",
  });
