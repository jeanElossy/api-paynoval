// File: controllers/adminCancelRefund.controller.js

"use strict";

const createError = require("http-errors");

const {
  startTxSession,
  canUseSharedSession,
  runInTransaction,
} = require("../services/transactions/shared/runtime");

const {
  processAdminCancelRefund,
} = require("../services/cancellation.service");

/**
 * L'auteur authentifié passe AVANT celui du corps (2026-12-24) : l'inverse
 * laissait signer une annulation du nom d'un collègue. Le corps ne sert qu'à
 * l'appel interne du backend, qui a lui-même vérifié la personne.
 */
function getActorFromRequest(req) {
  const signedIn = req.user || req.admin || null;
  const actor = signedIn || req.body?.requestedBy || {};
  const role = actor.role || "support";

  return {
    id: actor.id || actor._id || null,
    email: actor.email || null,
    role,
    source: (!signedIn && actor.source) || role,
  };
}

function getIdempotencyKey(req, transactionId) {
  return String(
    req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"] ||
      req.body?.idempotencyKey ||
      `admin-cancel-refund:${transactionId}`
  ).trim();
}

/**
 * POST /api/v1/internal/transactions/:transactionId/cancel-refund
 *
 * Endpoint interne appelé par le backend principal.
 * Il ne doit jamais être exposé directement au mobile ou au back-office.
 */
async function adminCancelRefundController(req, res, next) {
  /**
   * TROIS COUCHES, DANS CET ORDRE — c'est la structure de Stripe et de Wise.
   *
   *   1. transport : on lit et on valide la requête, HORS transaction ;
   *   2. unité de travail : `runInTransaction`, rejouable, sans `res` ;
   *   3. sérialisation : la réponse est écrite APRÈS.
   *
   * La validation vivait auparavant dans la transaction : elle y ouvrait un
   * verrou pour rien, et un `throw createError(400)` provoquait une annulation
   * de transaction là où une simple erreur de saisie suffisait.
   */
  const transactionId =
    req.params?.transactionId || req.body?.transactionId || null;

  const reason = String(req.body?.reason || "").trim();

  if (!transactionId) {
    return next(createError(400, "transactionId requis"));
  }

  if (!reason || reason.length < 5) {
    return next(
      createError(400, "Le motif d’annulation/remboursement est obligatoire")
    );
  }

  const requestedBy = getActorFromRequest(req);
  const idempotencyKey = getIdempotencyKey(req, transactionId);

  const session = await startTxSession();

  try {
    const result = await runInTransaction(session, (activeSession) =>
      processAdminCancelRefund({
        transactionId,
        reason,
        requestedBy,
        idempotencyKey,
        ip: req.ip,
        session: activeSession,
      })
    );

    session.endSession();

    const { afterCommit, ...data } = result;
    if (afterCommit) await afterCommit();

    return res.status(200).json({
      success: true,
      message: data.alreadyProcessed
        ? "Cette transaction a déjà été annulée/remboursée."
        : data.refunded
          ? "Virement remboursé en totalité, frais compris."
          : "Transaction annulée et remboursement effectué.",
      data,
    });
  } catch (error) {
    /**
     * `withTransaction` a déjà annulé avant de propager. Cette annulation
     * défensive ne couvre que le cas où la transaction serait restée ouverte ;
     * elle est sans effet sinon.
     */
    try {
      if (canUseSharedSession() && session.inTransaction?.()) {
        await session.abortTransaction();
      }
    } catch {}

    session.endSession();
    next(error);
  }
}

module.exports = {
  adminCancelRefundController,
};