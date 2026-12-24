"use strict";

/**
 * ============================================================================
 * EXÉCUTEUR INTERAC (2026-12-16)
 * ============================================================================
 *
 * Deux opérations, calquées sur le rail carte :
 *   - DÉPÔT  (`INTERAC_COLLECTION_TO_PAYNOVAL`) : demande d'argent Interac au
 *     client ; le portefeuille n'est crédité qu'au règlement confirmé
 *     (`settleExternalTransaction`, rappel signé ou relecture) ;
 *   - RETRAIT (`PAYNOVAL_TO_INTERAC_PAYOUT`) : virement Interac vers les
 *     PROPRES coordonnées vérifiées du client (e-mail ou téléphone du profil,
 *     fixées à l'initiation par le serveur — jamais une adresse du corps).
 *
 * Le mode de la transaction choisit le monde (réel ou simulation) dans la
 * fabrique, et nulle part ailleurs. L'adaptateur réel refuse tant que la
 * spécification d'Interac n'est pas branchée (`providers/interac/`).
 */

const createError = require("http-errors");
const { exigerMontant, exigerDevise } = require("../../../utils/montant");
const { getProviderAdapter } = require("../../../providers/providerSelector");
const { sendToProvider } = require("./sendToProvider");

const PROVIDER = "interac";

/** Coordonnées Interac fixées par le serveur à l'initiation (`metadata.interacContact`). */
function contactOf(tx) {
  const c = tx?.metadata?.interacContact || {};
  const email = String(c.email || "").trim().toLowerCase() || null;
  const phone = String(c.phone || "").trim() || null;
  const name = c.thirdParty === true ? String(c.name || "").trim() || null : null;
  if (!email && !phone) {
    throw createError(409, "Coordonnées Interac du compte absentes : opération impossible.", {
      code: "INTERAC_CONTACT_MISSING",
    });
  }
  return { email, phone, name };
}

function base(tx) {
  return {
    txReference: tx.reference,
    reference: tx.reference,
    idempotencyKey: tx.idempotencyKey || tx.reference,
    flow: tx.flow,
    provider: PROVIDER,
    metadata: { rail: PROVIDER, txCoreReference: tx.reference, txCoreTransactionId: String(tx._id) },
    tx,
  };
}

function buildInteracPayoutPayload(tx) {
  return {
    ...base(tx),
    /** Règle B.2 — absent ⇒ on ARRÊTE, pas 0. */
    amount: exigerMontant(tx.amountTarget ?? tx.localAmount, "interac.payout.amount"),
    currency: exigerDevise(tx.currencyTarget ?? tx.localCurrencySymbol, "interac.payout.currency"),
    // Tiers : son nom (fixé à l'initiation) ; retrait vers soi : le titulaire du compte.
    recipient: (() => {
      const c = contactOf(tx);
      return { email: c.email, phone: c.phone, name: c.name || tx.senderName || null, thirdParty: Boolean(c.name) };
    })(),
  };
}

function buildInteracCollectionPayload(tx) {
  return {
    ...base(tx),
    amount: exigerMontant(tx.amountSource ?? tx.amount, "interac.collect.amount"),
    currency: exigerDevise(tx.currencySource ?? tx.senderCurrencySymbol, "interac.collect.currency"),
    payer: (() => {
      const c = contactOf(tx);
      return { email: c.email, phone: c.phone, name: tx.senderName || null };
    })(),
  };
}

function resultOf(result, transaction, fallbackStatus) {
  return {
    ok: result?.ok !== false,
    mock: result?.raw?.mock === true || result?.mock === true,
    errorCode: result?.errorCode || null,
    errorMessage: result?.errorMessage || result?.message || null,
    providerStatus: result?.externalStatus || result?.status || fallbackStatus,
    providerReference: result?.providerReference || transaction.providerReference || null,
    raw: result?.raw || null,
  };
}

async function executeInteracPayout({ transaction }) {
  const adapter = getProviderAdapter({ rail: PROVIDER, provider: PROVIDER, mode: transaction.mode });
  if (!adapter || typeof adapter.payout !== "function") throw createError(500, "Adaptateur Interac introuvable");
  return resultOf(await sendToProvider(adapter, "payout", buildInteracPayoutPayload(transaction)), transaction, "PROVIDER_SUBMITTED");
}

async function startInteracCollection({ transaction }) {
  const adapter = getProviderAdapter({ rail: PROVIDER, provider: PROVIDER, mode: transaction.mode });
  if (!adapter || typeof adapter.collect !== "function") throw createError(500, "Adaptateur Interac introuvable");
  return resultOf(await sendToProvider(adapter, "collect", buildInteracCollectionPayload(transaction)), transaction, "AWAITING_PROVIDER_PAYMENT");
}

module.exports = {
  executeInteracPayout,
  startInteracCollection,
  buildInteracPayoutPayload,
  buildInteracCollectionPayload,
};
