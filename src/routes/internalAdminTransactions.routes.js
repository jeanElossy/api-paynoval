// File: routes/internalAdminTransactions.routes.js

"use strict";

const express = require("express");
const { getInflight } = require("../controllers/internalServiceControl.controller");
const { verifyInternalToken } = require("../middleware/verifyInternalToken");
const { staffOnly } = require("../middleware/internalCaller");

/**
 * Conformité et journal AML sont lus par la PASSERELLE, qui présente son propre
 * jeton : `verifyInternalToken` la refusait dès que les jetons étaient distincts,
 * et ne savait rien de la personne. Mêmes rôles que `adminComplianceRoutes`.
 */
const COMPLIANCE_READERS = ["admin", "superadmin", "compliance", "fraud-analyst", "readonly"];

const {
  listInternalAdminTransactions,
  getInternalAdminTransactionById,
  getInternalAdminUserStats,
} = require("../controllers/internalAdminTransactions.controller");

const {
  getInternalDashboardStats,
  getInternalPeriodReport,
} = require("../controllers/internalDashboardStats.controller");

const {
  getInternalTreasuryAnalytics,
  getInternalTreasuryPosition,
  getInternalVaultPositions,
} = require("../controllers/internalTreasuryAnalytics.controller");

const {
  executeInternalAdminAdjustment,
} = require("../controllers/internalAdminAdjustments.controller");

const {
  listComplianceCases,
} = require("../controllers/internalAdminCompliance.controller");

const { listAmlLogs } = require("../controllers/internalAdminAmlLogs.controller");

const riskAdmin = require("../controllers/internalAdminRisk.controller");
const safeguarding = require("../controllers/internalSafeguarding.controller");
const backoffice = require("../controllers/internalBackoffice.controller");
const regulatory = require("../controllers/internalAdminRegulatory.controller");
const providerCosts = require("../controllers/internalProviderCosts.controller");
const transferClaims = require("../controllers/internalTransferClaims.controller");

const router = express.Router();

// Agrégats du tableau de bord. Monté AVANT `/internal/admin/transactions/:id`
// n'est pas nécessaire (chemins disjoints), mais on garde les routes de
// statistiques groupées en tête pour la lisibilité.
router.get(
  "/internal/admin/dashboard/stats",
  verifyInternalToken,
  getInternalDashboardStats
);

/**
 * Service-control drain measure (docs/architecture/service-control.md §8):
 * in-flight counts by flow and provider — numbers only.
 */
router.get("/internal/service-control/inflight", verifyInternalToken, getInflight);

/**
 * Grand livre et analytiques de trésorerie (frais, marge de change, parrainage).
 *
 * Un seul endpoint pour les quatre écrans : le paramètre `sections` permet à
 * chaque écran du back-office de ne déclencher que les agrégations dont il a
 * besoin, sans multiplier les allers-retours HTTP ni recalculer les trois
 * autres blocs à chaque appel.
 */
router.get(
  "/internal/admin/treasury/analytics",
  verifyInternalToken,
  getInternalTreasuryAnalytics
);

router.get(
  "/internal/admin/treasury/position",
  verifyInternalToken,
  getInternalTreasuryPosition
);

router.get(
  "/internal/admin/treasury/vault-positions",
  verifyInternalToken,
  getInternalVaultPositions
);

// Extrait du grand livre pour le comptable, et parcours client en comptes seulement.
router.get("/internal/admin/ledger-export", verifyInternalToken, backoffice.ledgerExport);
router.post("/internal/admin/transfer-activity", verifyInternalToken, backoffice.transferActivity);

// Protection des fonds clients : total dû figé chaque jour, relevés de banque à deux personnes.
router.get("/internal/admin/safeguarding", verifyInternalToken, safeguarding.overview);
router.post("/internal/admin/safeguarding/daily", verifyInternalToken, safeguarding.runDaily);
router.post("/internal/admin/safeguarding/accounts", verifyInternalToken, safeguarding.proposeAccount);
router.post("/internal/admin/safeguarding/accounts/:id/:decision", verifyInternalToken, safeguarding.decideAccount);
router.post("/internal/admin/safeguarding/statements", verifyInternalToken, safeguarding.enterStatement);
router.post("/internal/admin/safeguarding/statements/:id/:decision", verifyInternalToken, safeguarding.decideStatement);
router.post("/internal/admin/safeguarding/gaps", verifyInternalToken, safeguarding.explainGap);

// Transferts par lien SMS : état du lien et renvoi demandé par le support.
router.get("/internal/admin/transfer-claims", verifyInternalToken, transferClaims.list);
router.post("/internal/admin/transfer-claims/:transactionId/resend", verifyInternalToken, transferClaims.resend);

// Solde de l'entreprise chez le prestataire, et marge une fois son coût déduit.
router.get("/internal/admin/treasury/provider-balance", verifyInternalToken, providerCosts.getProviderBalance);
router.get("/internal/admin/treasury/provider-margin", verifyInternalToken, providerCosts.getProviderMargin);

router.get(
  "/internal/admin/transactions",
  verifyInternalToken,
  listInternalAdminTransactions
);

router.get(
  "/internal/admin/transactions/:id",
  verifyInternalToken,
  getInternalAdminTransactionById
);

/**
 * Indicateurs d'un compte, agrégés côté serveur.
 *
 * Monté ici et pas sous `/internal/admin/transactions/...` : le chemin décrit
 * la ressource observée (un utilisateur), pas la collection interrogée. Un
 * `/transactions/user/:id` aurait de plus été capté par la route `:id`
 * ci-dessus, qui aurait cherché une transaction nommée « user ».
 */
router.get(
  "/internal/admin/users/:id/stats",
  verifyInternalToken,
  getInternalAdminUserStats
);

/**
 * Exécution d'un ajustement manuel de solde décidé au back-office.
 *
 * Route hébergée dans ce fichier plutôt que dans un routeur dédié afin de
 * réutiliser exactement `verifyInternalToken` ci-dessus. Le dépôt compte déjà
 * trois implémentations distinctes du contrôle de token interne, chacune avec
 * sa propre chaîne de repli : en ajouter une quatrième pour l'unique route qui
 * déplace de l'argent sur décision humaine serait le pire endroit où introduire
 * un écart.
 *
 * POST /api/v1/internal/admin/adjustments/execute
 */
router.post(
  "/internal/admin/adjustments/execute",
  verifyInternalToken,
  executeInternalAdminAdjustment
);

/* -------------------------------------------------------------------------- */
/* Conformité — back-office                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Ces deux routes remplacent des surfaces qui vivaient dans la passerelle :
 *
 *   · `controllers/adminCompliance.controller.js` — qui appelait ici une route
 *     inexistante, prenait un 404, et se repliait en silence sur un filtrage
 *     en mémoire des 500 dernières transactions ;
 *   · `routes/aml.js` — qui lisait un `AMLLog` de la base de la passerelle,
 *     lequel cesse d'être alimenté maintenant que l'AML vit ici.
 *
 * Elles sont dans Tx-Core parce que c'est lui qui écrit le journal. Une surface
 * de lecture séparée du service qui produit la donnée finit toujours par lire
 * autre chose que ce qui a été écrit.
 */
router.get(
  "/internal/admin/compliance/transactions",
  staffOnly(COMPLIANCE_READERS),
  listComplianceCases
);

router.get("/internal/admin/aml/logs", staffOnly(), listAmlLogs);

/* Read models and decisions for the console; the backend applies the roles. */
router.get("/internal/admin/reconciliation/latest", verifyInternalToken, riskAdmin.latestReconciliation);
router.post("/internal/admin/reconciliation/run", verifyInternalToken, riskAdmin.rerunReconciliation);
router.post("/internal/admin/reserves/:transactionId/release", verifyInternalToken, riskAdmin.releaseReserve);
router.get("/internal/admin/accounts/:userId/closure-check", verifyInternalToken, riskAdmin.accountClosureCheck);
router.get("/internal/admin/review-cases", verifyInternalToken, riskAdmin.listReviewCases);
router.post("/internal/admin/review-cases/:transactionId/decide", verifyInternalToken, riskAdmin.decideReviewCase);
router.get("/internal/admin/reports/period", verifyInternalToken, getInternalPeriodReport);
router.post("/internal/admin/client-risk-signals", verifyInternalToken, riskAdmin.clientRiskSignals);
router.get("/internal/admin/risk-policy", verifyInternalToken, riskAdmin.listRiskPolicies);
router.post("/internal/admin/risk-policy", verifyInternalToken, riskAdmin.proposeRiskPolicy);
// Avant la route à deux paramètres : « test » n'est pas un numéro de version.
router.post("/internal/admin/risk-policy/test", verifyInternalToken, backoffice.testRiskPolicy);
router.post("/internal/admin/risk-policy/:version/:decision", verifyInternalToken, riskAdmin.decideRiskPolicy);

// Déclarations réglementaires (télévirements internationaux à CANAFE, 2026-12-16).
router.get("/internal/admin/regulatory-reports", verifyInternalToken, regulatory.list);
router.get("/internal/admin/regulatory-reports/:id", verifyInternalToken, regulatory.get);
router.post("/internal/admin/regulatory-reports/:id/prepare", verifyInternalToken, regulatory.prepare);
router.post("/internal/admin/regulatory-reports/:id/approve", verifyInternalToken, regulatory.approve);
router.post("/internal/admin/regulatory-reports/:id/reject", verifyInternalToken, regulatory.reject);
router.post("/internal/admin/regulatory-reports/:id/submitted", verifyInternalToken, regulatory.submitted);
router.get("/internal/admin/blacklist", verifyInternalToken, riskAdmin.listBlacklist);
router.post("/internal/admin/blacklist", verifyInternalToken, riskAdmin.addBlacklistEntry);
router.post("/internal/admin/blacklist/:id/deactivate", verifyInternalToken, riskAdmin.deactivateBlacklistEntry);

module.exports = router;
