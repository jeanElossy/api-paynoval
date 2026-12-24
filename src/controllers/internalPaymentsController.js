"use strict";

/**
 * PAIEMENT INTERNE GÉNÉRIQUE — RETIRÉ LE 2026-12-24 (faille P1 de l'audit)
 * ============================================================================
 *
 * `POST /api/v1/internal-payments` créditait n'importe quel portefeuille sur la
 * foi d'un `kind` reçu dans la requête : `bonus`, `cashback`,
 * `adjustment_credit`, `cagnotte_withdrawal`. Ni plafond, ni AML, ni trésorerie
 * débitée (la contrepartie partait sur `SYSTEM_CLEARING`), et le rapprochement
 * ne voyait rien. Le backend y relayait un `kind` choisi par le CLIENT : au
 * labo, un compte est passé de 0 à 4 000 000 XOF en 4 appels.
 *
 * Un moteur de paiement n'expose pas d'opération « créditer » (pratique de
 * Stripe et de Wise) : chaque mouvement a une cause, un chemin et des contrôles.
 *
 *   · virement ............... `handlers/initiateInternal.js`
 *   · cagnotte ............... `cagnotte*SettlementController.js`
 *   · prime de parrainage .... `services/internalReferralTransferService.js`
 *   · ajustement de l'équipe . `services/adminAdjustmentExecutionService.js`
 *
 * La route répond encore, pour qu'un ancien appelant reçoive un refus clair et
 * laisse une trace. Ne pas y remettre de mouvement d'argent.
 */

const logger = require("../utils/logger");

function refuseInternalPayment(req, res) {
  const body = req.body || {};

  logger.error("[internal-payments] appel d'une route RETIRÉE — aucun argent déplacé", {
    marqueur: "INTERNAL_PAYMENTS_RETIRED",
    requestId: req.id || req.headers?.["x-request-id"] || null,
    kind: String(body.kind || "").slice(0, 40),
    fromUserId: String(body.fromUserId || "").slice(0, 40),
    toUserId: String(body.toUserId || "").slice(0, 40),
    consequence:
      "un service interne appelle encore l'ancien paiement générique : le corriger",
  });

  return res.status(410).json({
    success: false,
    code: "INTERNAL_PAYMENTS_RETIRED",
    error: "Paiement interne générique retiré : utiliser le chemin propre à l'opération.",
  });
}

module.exports = { refuseInternalPayment };
