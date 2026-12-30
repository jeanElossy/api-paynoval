"use strict";

const mongoose = require("mongoose");

const { getTxConn } = require("../config/db");
const logger = require("../logger");
const { decideReview } = require("../services/risk/reviewDecision");
const { TYPES, normalizeFor } = require("../services/risk/normalizeIdentifiers");

const runs = () => require("../models/ReconciliationRun")(getTxConn());
const reviewCases = () => require("../models/TransactionReviewCase")(getTxConn());
const blacklist = () => require("../models/AmlBlacklistEntry")(getTxConn());
const wallets = () => require("../models/TxWalletBalance")(getTxConn());
const transactions = () => require("../models/Transaction")(getTxConn());

const JOBS_LIMIT = 20;

/** Live screening reads a cached list: a change must reach it at once. */
const refreshScreening = () => require("../services/risk").invalidateBlacklist();

const page = (req) => Math.max(parseInt(req.query.page, 10) || 1, 1);
const limit = (req) => Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);

/**
 * Latest result of each reconciliation job. Failing closed: an unreadable store
 * answers 503, because an empty list would read as "no discrepancy".
 */
exports.accountClosureCheck = async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.userId)) {
    return res.status(400).json({ success: false, error: "Identifiant invalide." });
  }

  try {
    const { readClosureBlockers } = require("../services/accounts/closureCheck");
    const userId = new mongoose.Types.ObjectId(req.params.userId);
    const blockers = await readClosureBlockers({ userId, Wallet: wallets(), Transaction: transactions() });
    return res.json({ success: true, data: { blockers } });
  } catch (err) {
    return next(err);
  }
};

exports.latestReconciliation = async (_req, res) => {
  try {
    const items = await runs()
      .find({ status: { $ne: "running" } })
      .sort({ startedAt: -1 })
      .limit(JOBS_LIMIT)
      .lean();

    const latest = new Map();
    for (const run of items) if (!latest.has(run.job)) latest.set(run.job, run);

    const { withLiveRepair } = require("../services/transactions/stuckReserveRepair");
    const data = await Promise.all([...latest.values()].map(async (run) => ({ ...run, anomalies: await withLiveRepair(run.anomalies) })));

    res.json({ success: true, data, readAt: new Date() });
  } catch (err) {
    res.status(503).json({ success: false, code: "RECONCILIATION_UNAVAILABLE", error: err.message });
  }
};

/** Un contrôle lit toute la base : une relance par minute au plus, quel que soit le nombre de clics. */
const RERUN_COOLDOWN_MS = 60 * 1000;
/** Au-delà, on répond « en cours » : la page relira le résultat. */
const RERUN_WAIT_MS = 10 * 1000;

/**
 * Relance le contrôle comptable sans attendre le passage quotidien. Il ne
 * corrige rien : il relit, sous le même verrou que la boucle planifiée.
 */
exports.rerunReconciliation = async (_req, res) => {
  const { runReconciliationOnce, readScheduleState } = require("../services/reconciliation/reconciliationScheduler");

  try {
    const { lastAttemptAt } = await readScheduleState();
    if (lastAttemptAt && Date.now() - new Date(lastAttemptAt).getTime() < RERUN_COOLDOWN_MS) {
      return res.status(429).json({ success: false, code: "RECONCILIATION_TOO_SOON", error: "Un contrôle vient de passer. Réessayez dans une minute." });
    }

    const run = runReconciliationOnce().catch((error) => ({ ran: true, error }));
    const outcome = await Promise.race([run, new Promise((resolve) => setTimeout(resolve, RERUN_WAIT_MS, null).unref())]);

    if (!outcome) return res.status(202).json({ success: true, data: { state: "running" } });
    if (outcome.error) throw outcome.error;
    if (!outcome.ran) return res.status(202).json({ success: true, data: { state: "running" } });
    return res.json({ success: true, data: { state: "done" } });
  } catch (err) {
    logger.error("[RECONCILE] relance demandée, échec", { message: err?.message || String(err) });
    return res.status(503).json({ success: false, code: "RECONCILIATION_UNAVAILABLE", error: "Le contrôle n'a pas pu être relancé." });
  }
};

/**
 * Rend au client l'argent resté réservé derrière une transaction close. Le
 * serveur rejuge tout (`stuckReserveRepair`) : un clic ne vaut pas preuve.
 */
exports.releaseReserve = async (req, res) => {
  const { transactionId } = req.params;
  const actor = String(req.body?.operatorId || "");

  if (!mongoose.isValidObjectId(transactionId) || !mongoose.isValidObjectId(actor)) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", error: "Demande invalide." });
  }

  try {
    const { auditRelease, releaseStuckReserve } = require("../services/transactions/stuckReserveRepair");
    const outcome = await releaseStuckReserve(transactionId, { actor });

    if (!outcome.released) {
      return res.status(409).json({ success: false, code: "RESERVE_NOT_RELEASABLE", reason: outcome.code, error: `Rien n'a été rendu : ${outcome.reason}.` });
    }

    // L'argent est rendu : une trace perdue se signale, elle n'annule pas la réponse.
    const audit = await auditRelease(outcome, { actor, source: "back-office" });
    if (!audit.ok) logger.error("[reserve] argent rendu, trace d'audit NON écrite", { transactionId, message: audit.error });

    const { amount, currency, reference } = outcome;
    return res.json({ success: true, data: { transactionId, reference, amount, currency } });
  } catch (err) {
    const status = Number(err?.status) || 500;
    logger.error("[reserve] argent NON rendu", { transactionId, message: err?.message || String(err) });
    return res.status(status).json({
      success: false,
      code: err?.code || null,
      error: status >= 500 ? "Rien n'a été rendu. Réessayez." : err.message,
    });
  }
};

exports.listReviewCases = async (req, res) => {
  const filter = { mode: "live" };
  if (req.query.status) filter.status = String(req.query.status);

  const skip = (page(req) - 1) * limit(req);
  const [items, total] = await Promise.all([
    reviewCases().find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit(req)).lean(),
    reviewCases().countDocuments(filter),
  ]);

  res.json({ success: true, data: items, total, page: page(req), limit: limit(req) });
};

/** La décision agit sur le virement, pas seulement sur le dossier (`risk/reviewDecision`). */
exports.decideReviewCase = async (req, res) => {
  const { decision, operatorId, note } = req.body || {};

  try {
    const data = await decideReview({ transactionId: req.params.transactionId, decision, operatorId, note });
    res.json({ success: true, data });
  } catch (err) {
    const status = Number(err?.status) || 500;
    // Une panne ne montre pas son message interne ; elle se journalise.
    if (status >= 500) {
      logger.error("[review] décision NON appliquée", {
        transactionId: String(req.params.transactionId || ""),
        message: err?.message || String(err),
      });
    }
    res.status(status).json({
      success: false,
      code: err?.code || null,
      error: status >= 500 ? "Décision non appliquée. Réessayez." : err.message,
    });
  }
};

const riskPolicies = () => require("../services/risk/riskPolicy").getRiskPolicyService();

const replyPolicyError = (res, err) =>
  res.status(err.status || 500).json({ success: false, code: err.code, error: err.message, details: err.details });

exports.listRiskPolicies = async (_req, res) => {
  try {
    res.json({ success: true, data: await riskPolicies().overview() });
  } catch (err) {
    replyPolicyError(res, err);
  }
};

exports.proposeRiskPolicy = async (req, res) => {
  try {
    const { review, weights, reason, actor } = req.body || {};
    res.status(201).json({ success: true, data: await riskPolicies().propose({ review, weights, reason, actor }) });
  } catch (err) {
    replyPolicyError(res, err);
  }
};

exports.decideRiskPolicy = async (req, res) => {
  try {
    const { version, decision } = req.params;
    const { actor, reason } = req.body || {};
    const data = await riskPolicies().decide({ version: Number(version), decision, actor, reason });
    res.json({ success: true, data });
  } catch (err) {
    replyPolicyError(res, err);
  }
};

exports.listBlacklist = async (req, res) => {
  const filter = req.query.active === "false" ? {} : { active: true };
  const skip = (page(req) - 1) * limit(req);

  const [items, total] = await Promise.all([
    blacklist().find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit(req)).lean(),
    blacklist().countDocuments(filter),
  ]);

  res.json({ success: true, data: items, total, types: TYPES, page: page(req), limit: limit(req) });
};

exports.addBlacklistEntry = async (req, res) => {
  const { type, value, reason, addedBy, expiresAt } = req.body || {};

  if (!TYPES.includes(type)) return res.status(400).json({ success: false, error: "Type inconnu." });

  const normalized = normalizeFor(type, value);
  if (!normalized) return res.status(400).json({ success: false, error: "Valeur invalide." });
  if (String(reason || "").trim().length < 10 || !addedBy) {
    return res.status(400).json({ success: false, error: "Motif et auteur obligatoires." });
  }

  const entry = await blacklist().create({
    type,
    value: normalized,
    reason: String(reason).trim(),
    addedBy: String(addedBy),
    expiresAt: expiresAt ? new Date(expiresAt) : null,
  });

  await refreshScreening();
  res.status(201).json({ success: true, data: entry });
};

/** Entries are deactivated, never deleted: past decisions stay explainable. */
exports.deactivateBlacklistEntry = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, error: "ID invalide." });
  }

  const entry = await blacklist().findByIdAndUpdate(req.params.id, { $set: { active: false } }, { returnDocument: "after" }).lean();
  if (!entry) return res.status(404).json({ success: false, error: "Entrée introuvable." });
  await refreshScreening();
  res.json({ success: true, data: entry });
};

/** Signaux du niveau de risque client, par lot. Une base illisible répond une erreur, jamais des zéros. */
exports.clientRiskSignals = async (req, res, next) => {
  const { MAX_USERS, readClientRiskSignals } = require("../services/risk/clientRiskSignals");
  const userIds = Array.isArray(req.body?.userIds) ? [...new Set(req.body.userIds.map(String))] : [];
  if (!userIds.length || userIds.length > MAX_USERS || !userIds.every((id) => /^[a-f0-9]{24}$/i.test(id))) {
    return res.status(400).json({ success: false, code: "USER_IDS_INVALID", error: "Liste de clients invalide." });
  }

  try {
    const data = await readClientRiskSignals({
      userIds,
      AMLLog: require("../models/AMLLog"),
      ReviewCase: reviewCases(),
      codeOf: require("./internalAdminCompliance.controller").codeConformite,
      toObjectId: (id) => new mongoose.Types.ObjectId(id),
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
};
