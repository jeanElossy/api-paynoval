"use strict";

/**
 * Détection des télévirements internationaux à déclarer à CANAFE (EFTR).
 *
 * Un tour (toutes les heures, sous `withCronLock`) : relit les transactions
 * RÉELLES confirmées des 7 derniers jours, écarte celles déjà couvertes par une
 * déclaration, applique `planEftrReports` et CRÉE les obligations manquantes
 * (insertion conditionnée par `groupKey` : un rejeu ou deux instances ne
 * créent jamais de doublon). N'écrit RIEN d'autre : aucun argent, aucune
 * transaction, aucune transmission à CANAFE.
 *
 * Il dit ce qu'il ne sait pas lire (anomalies : pays, montant, date ou
 * personne illisibles) et ce qui approche de l'échéance — jamais de numéro,
 * de nom ni de montant dans le journal.
 */

const { planEftrReports } = require("./eftrRules");
const { WORKERS, declareWorker } = require("../workerMetrics");

const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SCAN = 20000;
const DUE_SOON_MS = 24 * 60 * 60 * 1000;

async function runEftrScanOnce({
  Transaction,
  RegulatoryReport,
  now = Date.now(),
  logger = console,
} = {}) {
  const since = new Date(now - LOOKBACK_MS);
  // Un télévirement EFFECTUÉ : confirmé, ou confirmé puis remboursé (le
  // remboursement est une seconde opération, il n'efface pas la première).
  const transactions = await Transaction.find({
    mode: "live",
    $or: [
      { status: { $in: ["confirmed", "refunded"] }, confirmedAt: { $gte: since } },
      { status: "confirmed", confirmedAt: null, executedAt: { $gte: since } },
    ],
  })
    .select("reference sender receiver userId amountSource amountTarget currencySource currencyTarget confirmedAt executedAt metadata.corridorLock meta.corridorLock metadata.externalRecipient.phoneNumber metadata.interacContact")
    .limit(MAX_SCAN + 1)
    .lean();

  const truncated = transactions.length > MAX_SCAN;
  const batch = truncated ? transactions.slice(0, MAX_SCAN) : transactions;
  const ids = batch.map((t) => t._id);

  const coveredDocs = ids.length
    ? await RegulatoryReport.find({ transactionIds: { $in: ids } }).select("transactionIds").lean()
    : [];
  const coveredIds = coveredDocs.flatMap((d) => (d.transactionIds || []).map(String));

  const { reports, anomalies } = planEftrReports({ transactions: batch, coveredIds, now });

  let created = 0;
  for (const r of reports) {
    const res = await RegulatoryReport.updateOne(
      { groupKey: r.groupKey },
      {
        $setOnInsert: {
          ...r,
          mode: "live",
          status: "pending",
          history: [{ action: "detected", actor: { staffId: "system", role: "system", at: new Date(now) }, at: new Date(now) }],
        },
      },
      { upsert: true }
    );
    if (res.upsertedCount === 1) created += 1;
  }

  const dueSoon = await RegulatoryReport.countDocuments({
    status: { $in: ["pending", "prepared", "approved"] },
    dueAt: { $lt: new Date(now + DUE_SOON_MS) },
  });

  if (created) logger.warn?.(`[eftr] ${created} télévirement(s) international(aux) à déclarer à CANAFE détecté(s) — à traiter dans le back-office.`);
  if (anomalies.length) {
    const byCode = anomalies.reduce((acc, a) => ((acc[a.code] = (acc[a.code] || 0) + 1), acc), {});
    logger.error?.("[eftr] transactions ILLISIBLES pour la déclaration CANAFE — CONSÉQUENCE : non classées, revue humaine requise", byCode);
  }
  if (dueSoon) logger.error?.(`[eftr] ${dueSoon} déclaration(s) CANAFE échue(s) ou à échéance dans moins de 24 h.`);
  if (truncated) {
    logger.error?.(`[eftr] plus de ${MAX_SCAN} transactions sur 7 jours — CONSÉQUENCE : tour INCOMPLET, le reste au tour suivant.`);
  }

  return { scanned: batch.length, created, anomalies: anomalies.length, dueSoon, truncated };
}

function startEftrScanWorker({ env = process.env, logger = console, intervalMs } = {}) {
  if (String(env.REGULATORY_EFTR_WORKER || "").trim().toLowerCase() === "false") {
    logger.warn?.(
      "[eftr] détection des télévirements à déclarer à CANAFE INACTIVE (REGULATORY_EFTR_WORKER=false) — " +
        "CONSÉQUENCE : aucun télévirement international de 10 000 $ CA ou plus n'est signalé ; " +
        "le délai légal de 5 jours ouvrables court quand même."
    );
    declareWorker(WORKERS.REGULATORY_EFTR, { enabled: false, logger });
    return null;
  }

  const period = Math.max(5 * 60_000, Number(intervalMs || env.REGULATORY_EFTR_INTERVAL_MS) || 60 * 60_000);
  const metrics = declareWorker(WORKERS.REGULATORY_EFTR, { periodMs: period, logger });

  const tick = async () => {
    try {
      await metrics.record(async () => {
        const { withCronLock } = require("../cronLock");
        const { getTxConn } = require("../../config/db");
        return withCronLock("regulatory-eftr-scan", () =>
          runEftrScanOnce({
            Transaction: require("../../models/Transaction")(getTxConn()),
            RegulatoryReport: require("../../models/RegulatoryReport")(getTxConn()),
            logger,
          })
        );
      });
    } catch (err) {
      logger.error?.("[eftr] tour échoué", { message: err?.message || err });
    }
  };

  const timer = setInterval(tick, period);
  if (typeof timer.unref === "function") timer.unref();
  setTimeout(tick, 30_000).unref?.();

  logger.warn?.(
    `[eftr] détection des télévirements à déclarer à CANAFE ACTIVE — un tour toutes les ${Math.round(period / 60000)} min ` +
      "(≥ 10 000 $ CA, règle des 24 h, échéance 5 jours ouvrables). Lecture seule : n'écrit que les obligations."
  );

  return {
    tick,
    stop() {
      clearInterval(timer);
    },
  };
}

module.exports = { LOOKBACK_MS, MAX_SCAN, runEftrScanOnce, startEftrScanWorker };
