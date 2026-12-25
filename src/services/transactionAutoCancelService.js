// File: src/services/transactionAutoCancelService.js
"use strict";

const os = require("os");
const crypto = require("crypto");
const { restorePromotion } = require("./promotions/promotionRedemption");

let logger = console;
try {
  logger = require("../utils/logger");
} catch {}

const runtime = require("./transactions/shared/runtime");
const { WORKERS, declareWorker } = require("./workerMetrics");
const { publishDomainEvent } = require("./events/publisher");
const { releaseHeldReserve } = require("./transactions/shared/heldReserve");

const {
  AUTO_CANCELLABLE_STATUSES,
  INBOUND_FLOWS,
  expiryStatusFor,
  getAutoCancelAfterDays,
  getAutoCancelReason,
} = require("./transactions/shared/autoCancelPolicy");
const { auditLogLost } = require("./transactions/shared/auditLogLost");

const notificationService = (() => {
  try {
    return require("./transactions/transactionNotificationService");
  } catch (err) {
    logger.warn?.("[TX AUTO CANCEL] transactionNotificationService introuvable", {
      message: err?.message || err,
    });

    return {};
  }
})();

const notifyTransactionEvent =
  typeof notificationService.notifyTransactionEvent === "function"
    ? notificationService.notifyTransactionEvent
    : async () => null;

const AUTO_CANCEL_BATCH_SIZE = Math.max(
  1,
  Number(process.env.TX_AUTO_CANCEL_BATCH_SIZE || 50)
);

const AUTO_CANCEL_INTERVAL_MS = Math.max(
  30_000,
  Number(process.env.TX_AUTO_CANCEL_INTERVAL_MS || 5 * 60 * 1000)
);

const LOCK_TTL_MS = Math.max(
  60_000,
  Number(process.env.TX_AUTO_CANCEL_LOCK_TTL_MS || 10 * 60 * 1000)
);

function buildWorkerId() {
  return `${os.hostname()}:${process.pid}:${crypto
    .randomBytes(4)
    .toString("hex")}`;
}

function getTransactionModel() {
  if (!runtime.Transaction) {
    throw new Error("Transaction model indisponible dans runtime");
  }

  return runtime.Transaction;
}

function getSessionOptions(session) {
  if (!session) return {};
  return { session };
}

function getTxId(tx) {
  return String(tx?._id || tx?.id || tx?.transactionId || "");
}

function toNumber(value, fallback = 0) {
  if (value == null) return fallback;

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }

  if (typeof value === "string") {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  if (typeof value === "object") {
    if (typeof value.$numberDecimal === "string") {
      const n = Number(value.$numberDecimal);
      return Number.isFinite(n) ? n : fallback;
    }

    if (typeof value.$numberInt === "string") {
      const n = Number(value.$numberInt);
      return Number.isFinite(n) ? n : fallback;
    }

    if (typeof value.$numberLong === "string") {
      const n = Number(value.$numberLong);
      return Number.isFinite(n) ? n : fallback;
    }

    if (typeof value.toString === "function") {
      const n = Number(value.toString());
      return Number.isFinite(n) ? n : fallback;
    }
  }

  return fallback;
}

function normalizeCurrency(value) {
  const cur = String(value || "").trim().toUpperCase();

  if (!cur) return "";
  if (cur === "FCFA") return "XOF";
  if (cur === "CFA") return "XOF";
  if (cur === "$CAD") return "CAD";
  if (cur === "$USD") return "USD";

  return cur;
}

function resolveReservedCurrency(tx = {}) {
  return normalizeCurrency(
    tx.currencySource ||
      tx.senderCurrencySymbol ||
      tx.money?.source?.currency ||
      tx.currency ||
      ""
  );
}

function resolveReservedAmount(tx = {}) {
  return toNumber(
    tx.money?.source?.amount ??
      tx.amountSource ??
      tx.amount ??
      tx.grossAmount ??
      0
  );
}

/**
 * Présélection en base ; le verdict appartient à `expiryStatusFor`, rejugé sur
 * le document relu sous session.
 */
function buildExpiredQuery(now = new Date()) {
  const createdBefore = new Date(now.getTime() - getAutoCancelAfterDays() * 24 * 60 * 60 * 1000);

  return {
    beneficiaryCredited: { $ne: true },
    fundsCaptured: { $ne: true },
    autoCancelledAt: null,

    $and: [
      {
        $or: [
          { status: { $in: AUTO_CANCELLABLE_STATUSES } },
          {
            status: "processing",
            flow: { $in: INBOUND_FLOWS },
            $or: [{ mode: "sandbox" }, { "metadata.execution.submittedAt": { $exists: false } }],
          },
        ],
      },
      {
        $or: [
          { autoCancelAt: { $lte: now } },
          // `null` couvre aussi un champ absent (transactions anciennes).
          { autoCancelAt: null, createdAt: { $lte: createdBefore } },
        ],
      },
    ],
  };
}

function buildLockQuery() {
  const staleLockDate = new Date(Date.now() - LOCK_TTL_MS);

  return {
    $or: [
      { autoCancelLockAt: null },
      { autoCancelLockAt: { $exists: false } },
      { autoCancelLockAt: { $lte: staleLockDate } },
    ],
  };
}

async function findExpiredTransactions({
  limit = AUTO_CANCEL_BATCH_SIZE,
} = {}) {
  const Transaction = getTransactionModel();

  return Transaction.find({ $and: [buildExpiredQuery(), buildLockQuery()] })
    .sort({ autoCancelAt: 1, createdAt: 1 })
    .limit(Math.max(1, Number(limit || AUTO_CANCEL_BATCH_SIZE)))
    .lean();
}

async function lockTransaction(tx, workerId) {
  const Transaction = getTransactionModel();
  const txId = getTxId(tx);

  if (!txId) return null;

  return Transaction.findOneAndUpdate(
    {
      _id: txId,
      $and: [buildExpiredQuery(), buildLockQuery()],
    },
    {
      $set: {
        autoCancelLockAt: new Date(),
        autoCancelWorkerId: workerId,
        lastAutoCancelError: "",
      },
    },
    {
      returnDocument: "after",
    }
  );
}

async function clearAutoCancelLock(tx, workerId, extraSet = {}) {
  const Transaction = getTransactionModel();
  const txId = getTxId(tx);

  if (!txId) return;

  await Transaction.updateOne(
    {
      _id: txId,
      autoCancelWorkerId: workerId,
    },
    {
      $set: {
        autoCancelLockAt: null,
        autoCancelWorkerId: "",
        ...extraSet,
      },
    }
  );
}

async function markFailure(tx, err) {
  const Transaction = getTransactionModel();
  const txId = getTxId(tx);

  if (!txId) return;

  await Transaction.updateOne(
    { _id: txId },
    {
      $set: {
        // Le verrou reste posé : il espace les essais, et une transaction qui
        // échoue toujours ne bloque plus la file devant les autres.
        autoCancelLockAt: new Date(),
        autoCancelWorkerId: "",
        lastAutoCancelError: String(
          err?.message || err || "AUTO_CANCEL_FAILED"
        ).slice(0, 2000),
      },
    }
  );
}

/**
 * L'argent rendu à l'échéance est un mouvement comme un autre : la surveillance
 * et le rapprochement doivent le voir. Aucun événement ne partait d'ici.
 */
function publishExpired({ tx, finalStatus, now, session }) {
  const failed = finalStatus === "failed";

  return publishDomainEvent(
    {
      name: failed ? "transaction.failed.v1" : "transaction.cancelled.v1",
      aggregateId: String(tx._id),
      occurredAt: now,
      payload: {
        transactionId: String(tx._id),
        reference: tx.reference || "",
        senderId: String(tx.sender || ""),
        amount: resolveReservedAmount(tx),
        currency: resolveReservedCurrency(tx),
        ...(failed
          ? { errorCode: "EXPIRED_UNPAID", failedAt: now.toISOString() }
          : { reason: "AUTO_CANCELLED_EXPIRED", cancelledAt: now.toISOString() }),
        mode: String(tx.mode || ""),
      },
    },
    session
  );
}

async function cancelLockedTransaction(lockedTx, workerId) {
  const Transaction = getTransactionModel();
  const reason = getAutoCancelReason();

  let session = null;
  let useSession = false;

  try {
    session = await runtime.startTxSession();
    useSession = !!session && runtime.canUseSharedSession();

    /**
     * UNITÉ DE TRAVAIL REJOUABLE.
     *
     * Le worker peut tourner sur plusieurs instances : un conflit d'écriture sur
     * la même transaction est donc un cas normal, pas une anomalie. Le pilote
     * rejoue le corps, qui relit l'état et refait son verdict d'éligibilité —
     * c'est précisément ce qu'il faut : rejouer un jugement, pas le supposer.
     *
     * La sortie « plus éligible » RENVOIE au lieu d'annuler puis de sortir : la
     * libération du verrou est une écriture HORS transaction, elle doit rester
     * après.
     */
    let promotionToRestore = null;

    const result = await runtime.runInTransaction(session, async () => {
      const tx = await Transaction.findOne({
        _id: lockedTx._id,
        autoCancelWorkerId: workerId,
      }).session(useSession ? session : null);

      const finalStatus = tx ? expiryStatusFor(tx) : null;

      if (!finalStatus) {
        return {
          ok: false,
          skipped: true,
          reason: "NOT_ELIGIBLE_ANYMORE",
        };
      }

      const now = new Date();
      const wasUnderReview = tx.status === "pending_review";

      /**
       * TOUTE LA RÉSERVE, OU RIEN (2026-12-24). Une réserve incomplète ou
       * introuvable passait quand même à `cancelled` : l'argent restait bloqué
       * derrière une transaction close, et plus personne ne la relisait.
       * `releaseHeldReserve` lève ; l'échec est noté et le tour suivant réessaie.
       */
      const releaseResult = await releaseHeldReserve({
        tx,
        session: useSession ? session : null,
        now,
      });

      tx.status = finalStatus;
      tx.providerStatus = finalStatus === "failed" ? "EXPIRED_UNPAID" : "AUTO_CANCELLED_EXPIRED";
      promotionToRestore = tx.promotion || null;

      if (finalStatus === "cancelled") {
        tx.cancelledAt = tx.cancelledAt || now;
        tx.cancelReason = tx.cancelReason || reason;
      } else {
        tx.failure = { failedAt: now, reason: "EXPIRED_UNPAID" };
      }

      tx.autoCancelledAt = now;
      tx.autoCancelReason = reason;
      tx.autoCancelLockAt = null;
      tx.autoCancelWorkerId = "";
      tx.lastAutoCancelError = "";

      if (releaseResult.released) tx.reversedAt = tx.reversedAt || now;

      tx.meta = {
        ...(tx.meta && typeof tx.meta === "object" ? tx.meta : {}),
        autoCancelled: true,
        autoCancelReason: reason,
        autoCancelWorkerId: workerId,
        autoCancelledAt: now,
        reserveRelease: releaseResult,
      };

      tx.metadata = {
        ...(tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {}),
        autoCancelled: true,
        autoCancelReason: reason,
        autoCancelWorkerId: workerId,
        autoCancelledAt: now,
        reserveRelease: releaseResult,
      };

      await tx.save(getSessionOptions(useSession ? session : null));

      /**
       * L'entrée d'audit est PRÉPARÉE ici mais ÉCRITE après le commit : ce
       * corps est rejouable, et une trace d'audit en double vaut une trace
       * fausse.
       */
      const auditEntry = {
        userId: String(tx.sender || tx.userId || ""),
        type: "auto_cancel",
        provider: tx.provider || tx.destination || "paynoval",
        amount: resolveReservedAmount(tx),
        currency: resolveReservedCurrency(tx),
        toEmail: tx.recipientEmail || tx.receiverEmail || "",
        details: {
          transactionId: String(tx._id),
          reference: tx.reference,
          reason,
          autoCancelledAt: now,
          reserveRelease: releaseResult,
        },
        flagged: false,
        flagReason: "",
        transactionId: tx._id,
      };

      try {
        await notifyTransactionEvent(
          tx,
          finalStatus,
          useSession ? session : null,
          resolveReservedCurrency(tx),
          // Un destinataire jamais prévenu du virement n'apprend pas sa fin.
          { senderOnly: wasUnderReview }
        );
      } catch (notifyErr) {
        /**
         * Un `catch` posé dans un corps rejouable avale aussi le conflit
         * d'écriture que le pilote attend pour rejouer — et la transaction
         * serait alors validée sans la notification. On ne rattrape donc que
         * ce qui est propre à la notification.
         */
        if (runtime.isTransactionLevelError(notifyErr)) throw notifyErr;

        logger.warn?.("[TX AUTO CANCEL] notification auto-cancel ignorée", {
          transactionId: String(tx._id),
          err: notifyErr?.message || notifyErr,
        });
      }

      await publishExpired({ tx, finalStatus, now, session: useSession ? session : null });

      logger.info?.("[TX AUTO CANCEL] transaction close à l'échéance", {
        finalStatus,
        transactionId: String(tx._id),
        reference: tx.reference,
        workerId,
        reserveRelease: releaseResult,
      });

      return {
        ok: true,
        transactionId: String(tx._id),
        reserveRelease: releaseResult,
        auditEntry,
      };
    });

    await restorePromotion(promotionToRestore);

    if (result?.auditEntry && typeof runtime.logTransaction === "function") {
      runtime.logTransaction(result.auditEntry).catch(
        auditLogLost({ scope: "autoCancel", transactionId: result.auditEntry?.transactionId, reference: result.auditEntry?.details?.reference })
      );
    }

    /**
     * Libération du verrou : écriture HORS transaction, volontairement. Elle ne
     * doit pas être annulée avec le travail — sinon le verrou resterait posé et
     * la transaction ne serait plus jamais reprise.
     */
    if (result?.skipped) {
      await clearAutoCancelLock(lockedTx, workerId);
    }

    return result;
  } catch (err) {
    try {
      if (session?.inTransaction?.()) {
        await session.abortTransaction();
      }
    } catch {}

    await markFailure(lockedTx, err);

    logger.error?.("[TX AUTO CANCEL] échec annulation automatique", {
      marqueur: "AUTO_CANCEL_FAILED",
      transactionId: getTxId(lockedTx),
      workerId,
      consequence: "la transaction reste ouverte et ses fonds réservés : un écart de réserve se traite à la main",
      err: err?.message || err,
      stack: err?.stack || "",
    });

    return {
      ok: false,
      transactionId: getTxId(lockedTx),
      reason: err?.message || "AUTO_CANCEL_FAILED",
    };
  } finally {
    try {
      session?.endSession?.();
    } catch {}
  }
}

async function processExpiredTransactions({
  limit = AUTO_CANCEL_BATCH_SIZE,
  workerId,
} = {}) {
  const wid = workerId || buildWorkerId();

  const expired = await findExpiredTransactions({
    limit,
  });

  let cancelled = 0;
  let skipped = 0;
  let failed = 0;

  for (const tx of expired) {
    const lockedTx = await lockTransaction(tx, wid);

    if (!lockedTx) {
      skipped += 1;
      continue;
    }

    const result = await cancelLockedTransaction(lockedTx, wid);

    if (result.ok) {
      cancelled += 1;
    } else if (result.skipped) {
      skipped += 1;
    } else {
      failed += 1;
    }
  }

  /**
   * ═══════════════════════════════════════════════════════════════════════
   * LES DOSSIERS DE REVUE ÉCHUS — refermés dans le MÊME passage
   * ═══════════════════════════════════════════════════════════════════════
   *
   * Un dossier de revue (`TransactionReviewCase`) porte un délai : passé lui,
   * le client n'a pas répondu. Sans balayage, ces dossiers morts s'accumulent
   * devant les opérateurs, et une file d'attente pleine de dossiers qui ne
   * bougeront jamais finit par ne plus être lue du tout.
   *
   * ⚠️ MARQUER `expired` NE LIBÈRE AUCUN FONDS. C'est la boucle ci-dessus qui
   * annule la transaction et libère la réserve, en passant par la machine à
   * états et les gardes du grand livre. Ce balayage-ci ne referme qu'un
   * dossier d'instruction — il n'a aucun pouvoir sur l'argent, et c'est
   * précisément ce qui permet de le faire tourner sans risque.
   *
   * ⚠️ ICI PLUTÔT QUE DANS UN WORKER À PART, pour une raison : les deux
   * balaient la même échéance vue de deux côtés. Un second minuteur, avec son
   * propre verrou et sa propre cadence, pourrait dériver de celui-ci — et
   * l'écart entre « le virement est annulé » et « le dossier est refermé »
   * serait invisible, donc jamais corrigé.
   *
   * ⚠️ IL NE FAIT JAMAIS ÉCHOUER L'ANNULATION. Le mouvement d'argent est
   * l'affaire sérieuse ; refermer un dossier est du rangement.
   */
  let reviewCasesExpired = 0;

  try {
    const { expireOverdueCases } = require("./risk/stepUpReview");
    /**
     * Par `runtime`, pas par `config/db` en direct : c'est l'accès canonique
     * aux connexions dans ce dépôt, et il est paresseux. Résoudre la connexion
     * par un second chemin en ferait une seconde source de vérité — le défaut
     * que ce projet a déjà payé sur l'adresse de la passerelle.
     */
    const ReviewCase = require("../models/TransactionReviewCase")(runtime.txConn);

    const out = await expireOverdueCases({ ReviewCase, limit });
    reviewCasesExpired = out.expired;
  } catch (err) {
    /**
     * Signalé, pas avalé (règle B.1) : un balayage qui ne tourne plus laisse
     * croire qu'il n'y a plus de dossiers échus, ce qui est exactement
     * l'inverse de la vérité.
     */
    logger?.warn?.("[autoCancel] dossiers de revue échus non balayés", {
      message: err?.message || String(err),
    });
  }

  return {
    workerId: wid,
    scanned: expired.length,
    cancelled,
    skipped,
    failed,
    reviewCasesExpired,
  };
}

/**
 * Annule MAINTENANT une transaction déjà échue, par le chemin exact du worker
 * (verrou propriétaire + durée de vie, libération par le grand livre, machine
 * à états). Rend `null` si la transaction n'est pas échue ou déjà prise.
 *
 * Seul usage : « réinitialiser la démo » d'un compte sandbox, qui rend échues
 * ses transactions ouvertes puis les fait annuler ici — sans chemin parallèle.
 */
async function cancelExpiredTransactionNow({ transactionId, workerId } = {}) {
  const wid = workerId || buildWorkerId();
  const lockedTx = await lockTransaction({ _id: transactionId }, wid);
  if (!lockedTx) return null;
  return cancelLockedTransaction(lockedTx, wid);
}

function startTransactionAutoCancelWorker({
  intervalMs = AUTO_CANCEL_INTERVAL_MS,
  batchSize = AUTO_CANCEL_BATCH_SIZE,
  workerId,
  /**
   * Travail d'un tour. Injectable pour que le test de câblage exerce le VRAI
   * `startTransactionAutoCancelWorker` sans ouvrir de connexion Mongo (règle
   * B.5 : les suites restent pures et rapides).
   */
  runOnce = processExpiredTransactions,
} = {}) {
  const enabled =
    String(process.env.TX_AUTO_CANCEL_ENABLED || "true").toLowerCase() !==
    "false";

  if (!enabled) {
    logger.warn?.("[TX AUTO CANCEL] worker désactivé par env");

    /**
     * Déclaré MÊME ÉTEINT : sans déclaration, il n'y a aucune série sur
     * /metrics, et une série absente ne déclenche aucune alerte. Éteint se lit
     * alors `worker_enabled=0`, ce qui n'est pas la même chose que « n'a jamais
     * démarré » (`-1`). Voir `services/workerMetrics.js`.
     */
    declareWorker(WORKERS.TX_AUTO_CANCEL, { enabled: false, logger });

    return {
      workerId: workerId || "",
      async tick() {},
      stop() {},
    };
  }

  const period = Math.max(30_000, Number(intervalMs));
  const metrics = declareWorker(WORKERS.TX_AUTO_CANCEL, { periodMs: period, logger });

  const wid = workerId || buildWorkerId();

  logger.info?.("[TX AUTO CANCEL] worker démarré", {
    workerId: wid,
    intervalMs,
    batchSize,
    autoCancelAfterDays: getAutoCancelAfterDays(),
  });

  /**
   * ⚠️ `metrics.record` est À L'INTÉRIEUR du try/catch qui journalise, pas
   * autour : il doit voir l'erreur AVANT qu'elle soit absorbée. Il la compte
   * (`worker_failures`) puis la relaie telle quelle — le journal existant ne
   * change pas de comportement.
   */
  const run = async () => {
    try {
      const result = await metrics.record(() =>
        runOnce({
          limit: batchSize,
          workerId: wid,
        })
      );

      if (result?.cancelled || result?.failed) {
        logger.info?.("[TX AUTO CANCEL] résultat", result);
      }
    } catch (err) {
      logger.error?.("[TX AUTO CANCEL] tick échoué", {
        workerId: wid,
        err: err?.message || err,
        stack: err?.stack || "",
      });
    }
  };

  run();

  const timer = setInterval(run, period);

  if (typeof timer.unref === "function") {
    timer.unref();
  }

  return {
    workerId: wid,

    /** Un tour, à la demande. Exposé pour le test de câblage. */
    tick: run,

    stop() {
      clearInterval(timer);

      logger.info?.("[TX AUTO CANCEL] worker arrêté", {
        workerId: wid,
      });
    },
  };
}

module.exports = {
  cancelExpiredTransactionNow,
  processExpiredTransactions,
  startTransactionAutoCancelWorker,
};