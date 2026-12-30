"use strict";

/**
 * ESSAI D'UN RÉGLAGE AVANT DE L'ACTIVER (2026-12-30), comme les « backtests » de
 * Stripe Radar : on rejoue des transactions passées avec les nouveaux poids. Les
 * signaux vus à l'époque sont enregistrés avec chaque transaction ; rien n'est
 * réécrit, et aucune décision passée ne change.
 */
const { bandFor, SOFT_SCORE_CAP, WEIGHTS } = require("./riskScore");

const MAX_TRANSACTIONS = 50_000;
const DAY_MS = 24 * 3600 * 1000;
const WINDOWS = Object.freeze([7, 30, 90]);
const HARD = new Set(["BLACKLIST", "SANCTIONED"]);

/** Score rejoué. Un signal retiré du moteur depuis garde le poids écrit à l'époque. */
function replayScore(reasons, weights) {
  const sum = reasons.reduce((total, { code, weight }) => total + Number(weights[code] ?? weight ?? 0), 0);
  return Math.min(Number(sum.toFixed(10)), SOFT_SCORE_CAP);
}

/** `null` : aucun signal enregistré, ou un signal dur que les réglages ne touchent pas. */
function replayBand(reasons, policy) {
  if (!Array.isArray(reasons) || reasons.some(({ code }) => HARD.has(code))) return null;
  return bandFor(replayScore(reasons, { ...WEIGHTS, ...policy.weights }), policy.review);
}

/**
 * @param {AsyncIterable} transactions  `{ _id, riskReasons }`
 * @param {Function} countRejected      parmi ces identifiants, combien l'équipe a refusés
 */
async function replayPolicy({ transactions, current, proposed, countRejected }) {
  const out = { read: 0, notScored: 0, reviewedNow: 0, reviewedAfter: 0, added: 0, removed: 0 };
  const released = [];

  for await (const { _id, riskReasons } of transactions) {
    out.read += 1;
    const before = replayBand(riskReasons, current);
    if (before === null) {
      out.notScored += 1;
      continue;
    }
    const after = replayBand(riskReasons, proposed);
    if (before === "review") out.reviewedNow += 1;
    if (after === "review") out.reviewedAfter += 1;
    if (before !== "review" && after === "review") out.added += 1;
    if (before === "review" && after !== "review") {
      out.removed += 1;
      released.push(String(_id));
    }
  }
  // Le chiffre qui compte : des refus de l'équipe qui passeraient sans être vus.
  return { ...out, missedRefusals: released.length ? await countRejected(released) : 0 };
}

async function testRiskPolicy({ review, weights = {}, days = 30, now = new Date() }) {
  const { getRiskPolicyService, validateRiskPolicy } = require("./riskPolicy");
  const errors = validateRiskPolicy({ review, weights });
  if (errors.length || !WINDOWS.includes(days)) {
    throw Object.assign(new Error(errors[0] || "Période d'essai invalide."), { status: 400, code: "RISK_POLICY_INVALID" });
  }

  const conn = require("../../config/db").getTxConn();
  const Transaction = require("../../models/Transaction")(conn);
  const ReviewCase = require("../../models/TransactionReviewCase")(conn);
  const transactions = Transaction.find({ mode: { $ne: "sandbox" }, createdAt: { $gte: new Date(now.getTime() - days * DAY_MS) } })
    .sort({ createdAt: -1 })
    .limit(MAX_TRANSACTIONS)
    .select("riskReasons.code riskReasons.weight")
    .lean()
    .cursor({ batchSize: 1000 });

  const result = await replayPolicy({
    transactions,
    current: await getRiskPolicyService().getActive(),
    proposed: { review, weights },
    countRejected: (ids) => ReviewCase.countDocuments({ transactionId: { $in: ids }, status: "rejected" }),
  });
  return { days, truncated: result.read === MAX_TRANSACTIONS, ...result };
}

module.exports = { WINDOWS, replayBand, replayPolicy, replayScore, testRiskPolicy };
