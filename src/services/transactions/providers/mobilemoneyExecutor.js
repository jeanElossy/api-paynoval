"use strict";

const { sanitizeMobileMoneyNextAction } = require("./nextAction");
const { isUsableName, cleanName } = require("../../payoutRecipients/payoutRecipientName");

function usableRecipientName(value) {
  return isUsableName(value) ? cleanName(value) : null;
}
const createError = require("http-errors");
const { exigerMontant, exigerDevise } = require("../../../utils/montant");
const { getProviderAdapter } = require("../../../providers/providerSelector");
const { sendToProvider } = require("./sendToProvider");

/**
 * Rang d'essai d'un ordre chez le prestataire (`metadata.providerAttempt`).
 * Il ne change QUE pour un nouvel essai après un refus SANS objet créé (solde
 * Monerails insuffisant) : la clé d'idempotence de l'ordre en dépend. Absent ou
 * illisible ⇒ 1, le premier essai.
 */
function providerAttemptOf(tx) {
  const n = Number(tx?.metadata?.providerAttempt);
  return Number.isSafeInteger(n) && n > 1 ? n : 1;
}

/**
 * Issue INCERTAINE ou attente de LIQUIDITÉ (adaptateur Monerails). Booléens
 * normalisés seulement — aucune donnée prestataire brute ne remonte par ici.
 */
function executionFlags(result) {
  return {
    uncertain: result?.uncertain === true,
    liquidityHold: result?.liquidityHold === true,
  };
}

/**
 * RAISON TECHNIQUE D'UN REFUS (2026-12-25), pour le back-office seulement.
 *
 * L'app ne reçoit qu'un code neutre (`OPERATOR_REFUSED`) ; sans ces quatre
 * champs, personne ne savait POURQUOI un dépôt était refusé. Ils sont relus un
 * par un et leur forme est vérifiée : un nom d'erreur, un nom de champ, un
 * statut HTTP, un numéro de demande. Jamais une phrase du prestataire, qui
 * pourrait citer un numéro ou un nom (règle B.4). `metadata.execution` n'est
 * jamais rendu au client (`transactionSerializer.js#INTERNAL_META`).
 */
const TECHNICAL_NAME = /^(?!.*\d{4})[A-Za-z][A-Za-z0-9_.[\]-]{1,63}$/;
const REQUEST_ID = /^[A-Za-z]{2,10}_[A-Za-z0-9]{6,64}$/;

function matching(value, pattern) {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function refusalFacts(result) {
  if (result?.ok !== false) return {};
  const raw = result.raw || {};
  const http = Number(raw.httpStatus);
  return {
    providerCode: matching(raw.providerCode, TECHNICAL_NAME),
    providerParam: matching(raw.param, TECHNICAL_NAME),
    providerHttpStatus: Number.isInteger(http) && http >= 400 && http <= 599 ? http : undefined,
    providerRequestId: matching(raw.requestId, REQUEST_ID),
  };
}

/*
 * Pays du téléphone : celui que le serveur a verrouillé à l'initiation
 * (`corridorLock`). Les champs `countryDest` et `countrySource` lus auparavant
 * n'ont jamais été écrits : l'opérateur recevait « pays absent » et refusait
 * tout (constaté au banc, 2026-12-24). Côté dépôt, aucun repli sur `tx.country`,
 * qui est le pays du compte crédité, pas celui du téléphone.
 */
function buildMobileMoneyPayoutPayload(tx) {
  const md = tx.metadata || {};
  const ext = md.externalRecipient || {};

  return {
    txReference: tx.reference,
    reference: tx.reference,
    idempotencyKey: tx.idempotencyKey || tx.reference,
    providerReference: tx.providerReference || null,
    flow: tx.flow,
    attempt: providerAttemptOf(tx),

    /** Règle B.2 — voir `utils/montant.js`. Absent ⇒ on ARRÊTE, pas 0. */
    amount: exigerMontant(
      tx.amountTarget ?? tx.localAmount,
      "mobilemoney.payout.amount"
    ),
    currency: exigerDevise(
      tx.currencyTarget ?? tx.localCurrencySymbol,
      "mobilemoney.payout.currency"
    ),

    recipient: {
      phone: ext.phoneNumber || tx.recipientPhone || null,
      // Jamais le texte de remplissage « Bénéficiaire externe » (transactions
      // antérieures au 2026-12-15) : sans nom réel, l'adaptateur REFUSE avant
      // tout envoi et les fonds sont rendus.
      name: usableRecipientName(ext.recipientName) || usableRecipientName(tx.nameDestinataire) || null,
    },

    phone: ext.phoneNumber || tx.recipientPhone || null,
    country: md.corridorLock?.targetCountry || tx.country || null,
    operator: ext.operator || tx.operator || md.provider || null,

    sender: {
      id: tx.sender ? String(tx.sender) : null,
      email: tx.senderEmail || null,
      name: tx.senderName || null,
    },

    description: tx.description || "PayNoval mobile money payout",

    metadata: {
      ...(md || {}),
      /**
       * Pas de repli `|| "wave"` : voir `providerExecutorRegistry`. Un
       * opérateur non résolu doit lever en amont, pas être choisi ici.
       */
      provider: tx.provider || md.provider || ext.operator || null,
      rail: "mobilemoney",
      txCoreReference: tx.reference,
      txCoreTransactionId: String(tx._id),
    },

    tx,
  };
}

function buildMobileMoneyCollectionPayload(tx) {
  const md = tx.metadata || {};
  const ext = md.externalSource || {};

  return {
    txReference: tx.reference,
    reference: tx.reference,
    idempotencyKey: tx.idempotencyKey || tx.reference,
    providerReference: tx.providerReference || null,
    flow: tx.flow,
    attempt: providerAttemptOf(tx),

    /** Règle B.2 — voir `utils/montant.js`. */
    amount: exigerMontant(
      tx.amountSource ?? tx.amount,
      "mobilemoney.collect.amount"
    ),
    currency: exigerDevise(
      tx.currencySource ?? tx.senderCurrencySymbol,
      "mobilemoney.collect.currency"
    ),

    sender: {
      phone: ext.phoneNumber || tx.senderPhone || null,
      name: ext.senderName || tx.senderName || null,
    },

    phone: ext.phoneNumber || tx.senderPhone || null,
    country: md.corridorLock?.sourceCountry || null,
    operator: ext.operator || tx.operator || md.provider || null,

    receiver: {
      id: tx.receiver ? String(tx.receiver) : null,
      email: tx.recipientEmail || null,
      name: tx.nameDestinataire || null,
    },

    description: tx.description || "PayNoval mobile money collection",

    metadata: {
      ...(md || {}),
      /**
       * Pas de repli `|| "wave"` : voir `providerExecutorRegistry`. Un
       * opérateur non résolu doit lever en amont, pas être choisi ici.
       */
      provider: tx.provider || md.provider || ext.operator || null,
      rail: "mobilemoney",
      txCoreReference: tx.reference,
      txCoreTransactionId: String(tx._id),
    },

    tx,
  };
}

async function executeMobileMoneyPayout({ req, transaction }) {
  /**
   * ⚠️ PLUS DE REPLI `|| "wave"` (2026-10-06). Il contredisait la règle B.2,
   * pourtant énoncée dans `providerExecutorRegistry` : un ordre dont
   * l'opérateur n'est pas résolu partait chez Wave en silence. On lève.
   */
  const provider = String(
    transaction.provider ||
      transaction.metadata?.provider ||
      transaction.metadata?.externalRecipient?.operator ||
      transaction.operator ||
      ""
  )
    .trim()
    .toLowerCase();

  if (!provider) {
    throw createError(422, "Opérateur mobile money non résolu — aucun repli n'est appliqué.");
  }

  // Le mode de la transaction choisit le monde (réel ou simulation).
  const adapter = getProviderAdapter({
    rail: "mobilemoney",
    provider,
    mode: transaction.mode,
  });

  if (!adapter || typeof adapter.payout !== "function") {
    throw createError(500, `Adapter mobile money payout introuvable (${provider})`);
  }

  const payload = buildMobileMoneyPayoutPayload(transaction);
  const result = await sendToProvider(adapter, "payout", payload);

  return {
    /**
     * ⚠️ `ok` DOIT REMONTER — c'est le verdict de l'opérateur.
     *
     * Il ne remontait pas. Le handler écrivait `pending → processing` sans
     * condition, y compris sur un refus explicite : la transaction restait
     * « en cours », fonds immobilisés, jusqu'au `SETTLEMENT_TIMEOUT` de 6 h
     * (`services/reconciliation/providerReconciliationRules.js`), alors que
     * l'opérateur avait déjà répondu non.
     */
    ok: result?.ok !== false,
    /**
     * `mock` remonte du bloc simulé de l'adapter (`raw.mock`). Sans lui,
     * une référence prestataire FABRIQUÉE est indiscernable d'une vraie
     * sur le document de transaction — même champ, même index. Un
     * booléen normalisé ne porte aucune donnée personnelle : il a sa
     * place dans la liste blanche de `sanitizeExecutionResult`.
     */
    mock: result?.raw?.mock === true || result?.mock === true,
    errorCode: result?.errorCode || null,
    errorMessage: result?.errorMessage || result?.message || null,

    providerStatus:
      result?.externalStatus ||
      result?.status ||
      "PROVIDER_SUBMITTED",
    providerReference:
      result?.providerReference ||
      transaction.providerReference ||
      null,
    ...executionFlags(result),
    ...refusalFacts(result),
    raw: result?.raw || result || null,
  };
}

async function startMobileMoneyCollection({ req, transaction }) {
  /**
   * ⚠️ PLUS DE REPLI `|| "wave"` (2026-10-06). Il contredisait la règle B.2,
   * pourtant énoncée dans `providerExecutorRegistry` : un ordre dont
   * l'opérateur n'est pas résolu partait chez Wave en silence. On lève.
   */
  const provider = String(
    transaction.provider ||
      transaction.metadata?.provider ||
      transaction.metadata?.externalSource?.operator ||
      transaction.operator ||
      ""
  )
    .trim()
    .toLowerCase();

  if (!provider) {
    throw createError(422, "Opérateur mobile money non résolu — aucun repli n'est appliqué.");
  }

  // Le mode de la transaction choisit le monde (réel ou simulation).
  const adapter = getProviderAdapter({
    rail: "mobilemoney",
    provider,
    mode: transaction.mode,
  });

  if (!adapter || typeof adapter.collect !== "function") {
    throw createError(500, `Adapter mobile money collection introuvable (${provider})`);
  }

  const payload = buildMobileMoneyCollectionPayload(transaction);
  const result = await sendToProvider(adapter, "collect", payload);

  return {
    /** Voir `executeMobileMoneyPayout` : le verdict de l'opérateur remonte. */
    ok: result?.ok !== false,
    /**
     * `mock` remonte du bloc simulé de l'adapter (`raw.mock`). Sans lui,
     * une référence prestataire FABRIQUÉE est indiscernable d'une vraie
     * sur le document de transaction — même champ, même index. Un
     * booléen normalisé ne porte aucune donnée personnelle : il a sa
     * place dans la liste blanche de `sanitizeExecutionResult`.
     */
    mock: result?.raw?.mock === true || result?.mock === true,
    errorCode: result?.errorCode || null,
    errorMessage: result?.errorMessage || result?.message || null,

    providerStatus:
      result?.externalStatus ||
      result?.status ||
      "AWAITING_PROVIDER_PAYMENT",
    providerReference:
      result?.providerReference ||
      transaction.providerReference ||
      null,
    ...executionFlags(result),
    ...refusalFacts(result),
    /**
     * Ce que le payeur doit faire pour valider le dépôt (Monerails : valider
     * sur son téléphone, saisir un code, page de l'opérateur). Déjà mis en
     * liste blanche par l'adaptateur ; `submitExternalExecution` le rend tel
     * quel à l'app.
     */
    // Second filtre (types fermés, champs nommés) : `./nextAction`.
    nextAction: sanitizeMobileMoneyNextAction(result?.nextAction),
    raw: result?.raw || result || null,
  };
}

module.exports = {
  providerAttemptOf,
  executeMobileMoneyPayout,
  startMobileMoneyCollection,
};