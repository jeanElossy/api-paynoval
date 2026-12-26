"use strict";

/**
 * ============================================================================
 * REPRISE DES ORDRES MONERAILS — LES DÉCISIONS (module PUR)
 * ============================================================================
 *
 * Un agrégateur ne se pilote pas qu'aux rappels : Stripe et Adyen recommandent
 * de compléter les webhooks par une relecture périodique. Trois situations
 * laissent sinon une transaction « en cours » pour toujours :
 *
 *   - `uncertain` — l'envoi n'a pas eu de réponse lisible (délai, réseau, 5xx) :
 *     on ne sait pas si l'ordre existe chez Monerails ;
 *   - `liquidity` — Monerails a refusé faute de solde (402) : RIEN n'est parti,
 *     les fonds de l'expéditeur restent réservés ;
 *   - `stale` — l'ordre existe, mais aucun rappel final n'est arrivé.
 *
 * Ce module DÉCIDE ; il n'écrit rien et n'appelle personne. L'orchestration
 * (`monerailsSync.js`) exécute la décision par les chemins existants : le
 * moteur de règlement unique (`settleExternalTransaction`) et le chemin
 * d'exécution unique (`submitExternalExecution`).
 *
 * Règles d'argent tenues ici :
 *   - une relecture INDISPONIBLE ne décide rien (on attend le tour suivant) ;
 *   - un ordre TROUVÉ chez Monerails n'est jamais renvoyé : on règle sur son
 *     statut relu, ou on attend ;
 *   - on ne déclare « non créé » qu'après un délai de grâce, sur une relecture
 *     réussie qui ne trouve RIEN pour notre référence ;
 *   - un versement incertain est RENVOYÉ avec la MÊME clé d'idempotence
 *     (Monerails la garde 24 h : renvoyer est sans risque de doublon) ; un
 *     encaissement incertain n'est PAS renvoyé (on ne relance pas une demande
 *     de paiement sur le téléphone d'un payeur 10 minutes plus tard) ;
 *   - une attente de liquidité est réessayée avec une NOUVELLE clé (essai + 1 :
 *     le 402 peut être mémorisé sous l'ancienne), pendant 24 h, puis la
 *     transaction échoue et l'expéditeur est remboursé par le moteur.
 */

const FLOW_KINDS = Object.freeze({
  PAYNOVAL_TO_MOBILEMONEY_PAYOUT: "payout",
  MOBILEMONEY_COLLECTION_TO_PAYNOVAL: "collection",
});

const SYNC_FLOWS = Object.freeze(Object.keys(FLOW_KINDS));

const TIMINGS = Object.freeze({
  /** Délai avant de conclure qu'un ordre incertain n'a pas été créé. */
  graceMs: 10 * 60 * 1000,
  /** Écart minimal entre deux essais (liquidité, renvoi). */
  retryEveryMs: 15 * 60 * 1000,
  /** Durée maximale d'une attente de liquidité, puis échec et remboursement. */
  liquidityMaxMs: 24 * 60 * 60 * 1000,
  /** Un ordre sans rappel final depuis ce délai est relu. */
  staleAfterMs: 30 * 60 * 1000,
  /** Un ordre toujours non final après ce délai est SIGNALÉ (jamais tranché seul). */
  alertAfterMs: 72 * 60 * 60 * 1000,
  /** Renvois d'un versement incertain, au plus. */
  maxResubmits: 3,
});

const ACTIONS = Object.freeze({
  WAIT: "wait",
  SETTLE: "settle",
  RECORD: "record",
  RESUBMIT: "resubmit",
  RETRY: "retry",
  FAIL: "fail",
  ALERT: "alert",
});

const FINAL_STATUSES = new Set(["completed", "failed"]);

/** Versement dont les fonds sont réservés et qui n'attend plus personne. */
const UNSENT_PROVIDER_STATUSES = new Set(["FUNDS_RESERVED", "CLAIMED_BY_RECIPIENT"]);

/** Date, texte ISO ou horodatage en ms → ms ; illisible ⇒ `null` (jamais « maintenant »). */
function toTime(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function syncStateOf(tx = {}) {
  const s = tx.metadata?.monerailsSync;
  return s && typeof s === "object" ? s : {};
}

function providerAttemptOf(tx = {}) {
  const n = Number(tx.metadata?.providerAttempt);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/**
 * Cette transaction relève-t-elle de la reprise, et pourquoi ?
 * @returns {null | { kind, reason, submittedAt }}
 */
function classifyCandidate(tx, now) {
  if (!tx || !["processing", "pending"].includes(tx.status) || tx.mode !== "live") return null;

  const kind = FLOW_KINDS[tx.flow];
  if (!kind) return null;

  // Un transfert vers un tiers qui attend sa réclamation n'est PAS parti.
  if (tx.providerStatus === "AWAITING_RECIPIENT_CLAIM") return null;

  const execution = tx.metadata?.execution || {};

  /**
   * ARRÊT EN PLEIN ENVOI (2026-12-24). Le verrou est posé avant l'appel ; si le
   * processus est mort avant d'écrire l'issue, `submittedAt` manque (ou date de
   * l'essai d'avant) et la transaction n'était jamais reprise. On relit chez
   * Monerails avant toute chose, comme pour une issue inconnue.
   */
  if (execution.inFlight === true) {
    const startedAt = toTime(execution.startedAt);
    return startedAt === null ? null : { kind, reason: "uncertain", submittedAt: startedAt };
  }

  const submittedAt = toTime(execution.submittedAt);

  if (submittedAt === null) {
    // Versement prêt mais jamais lancé : réclamé, approuvé après revue, ou
    // initié juste avant un arrêt. Les fonds sont réservés, l'ordre doit partir.
    if (kind !== "payout" || !UNSENT_PROVIDER_STATUSES.has(tx.providerStatus)) return null;
    const readyAt = toTime(tx.claimedByRecipientAt) ?? toTime(tx.metadata?.review?.decidedAt) ?? toTime(tx.createdAt);
    return readyAt === null ? null : { kind, reason: "uncertain", submittedAt: readyAt };
  }

  if (tx.status !== "processing") return null;

  const response = execution.providerResponse || {};

  if (response.liquidityHold === true) return { kind, reason: "liquidity", submittedAt };
  if (!tx.providerReference) return { kind, reason: "uncertain", submittedAt };
  if (now - submittedAt >= TIMINGS.staleAfterMs) return { kind, reason: "stale", submittedAt };

  return null;
}

/**
 * Ordre ACCEPTÉ par Monerails et sans verdict, que son client est en train de
 * regarder : son genre, sinon `null`. Un envoi incertain ou en attente de solde
 * n'en est pas un : lui seul le tour périodique peut le renvoyer ou l'échouer.
 */
function watchedOrderKind(tx) {
  if (!tx || tx.mode !== "live" || tx.status !== "processing" || !tx.providerReference) return null;
  if (tx.providerStatus === "AWAITING_RECIPIENT_CLAIM") return null;
  const execution = tx.metadata?.execution || {};
  if (execution.inFlight === true || execution.providerResponse?.liquidityHold === true) return null;
  return FLOW_KINDS[tx.flow] || null;
}

/** Verdict relu chez Monerails, bon à régler ? */
function hasFinalVerdict(retrieval) {
  return (
    retrieval?.outcome === "ok" &&
    retrieval.found === true &&
    !retrieval.multiple &&
    FINAL_STATUSES.has(retrieval.object?.canonicalStatus)
  );
}

/**
 * Que faire, au vu de la relecture chez Monerails ?
 *
 * @param {object} p
 * @param {object} p.tx
 * @param {{kind, reason, submittedAt}} p.candidate
 * @param {object} p.retrieval  résultat de `monerailsAdapter.retrieve`
 * @param {number} p.now
 */
function decideSyncAction({ tx, candidate, retrieval, now }) {
  const sync = syncStateOf(tx);
  const lastAttemptAt = toTime(sync.lastAttemptAt) ?? candidate.submittedAt;

  if (!retrieval || retrieval.outcome !== "ok") {
    // Ordre connu par son identifiant mais introuvable : anomalie à signaler.
    if (candidate.reason === "stale" && retrieval?.outcome === "refused") {
      return { action: ACTIONS.ALERT, code: "MONERAILS_ORDER_MISSING" };
    }
    return { action: ACTIONS.WAIT, why: "RETRIEVAL_UNAVAILABLE" };
  }

  if (retrieval.multiple) {
    // Deux ordres pour une référence : on ne choisit pas lequel croire.
    return { action: ACTIONS.ALERT, code: "MONERAILS_DUPLICATE_ORDERS" };
  }

  if (retrieval.found) {
    const object = retrieval.object;

    if (FINAL_STATUSES.has(object.canonicalStatus)) {
      return { action: ACTIONS.SETTLE, object };
    }

    if (!tx.providerReference) {
      // L'ordre existe : on enregistre sa référence, le rappel final suivra.
      return { action: ACTIONS.RECORD, object };
    }

    if (now - candidate.submittedAt >= TIMINGS.alertAfterMs) {
      return { action: ACTIONS.ALERT, code: "MONERAILS_ORDER_STUCK" };
    }

    return { action: ACTIONS.WAIT, why: "ORDER_IN_PROGRESS" };
  }

  /* Relecture réussie : AUCUN ordre pour notre référence. */

  if (candidate.reason === "stale") {
    return { action: ACTIONS.ALERT, code: "MONERAILS_ORDER_MISSING" };
  }

  if (candidate.reason === "liquidity") {
    const holdSince = toTime(sync.holdSince) ?? candidate.submittedAt;

    if (now - holdSince >= TIMINGS.liquidityMaxMs) {
      return { action: ACTIONS.FAIL, code: "PAYOUT_LIQUIDITY_TIMEOUT", holdSince };
    }

    if (now - lastAttemptAt >= TIMINGS.retryEveryMs) {
      return { action: ACTIONS.RETRY, attempt: providerAttemptOf(tx) + 1, holdSince };
    }

    return { action: ACTIONS.WAIT, why: "LIQUIDITY_BACKOFF", holdSince };
  }

  /* `uncertain` */

  if (now - lastAttemptAt < TIMINGS.graceMs) {
    return { action: ACTIONS.WAIT, why: "GRACE_PERIOD" };
  }

  if (candidate.kind === "collection") {
    return { action: ACTIONS.FAIL, code: "COLLECTION_NOT_CREATED" };
  }

  if ((Number(sync.resubmits) || 0) >= TIMINGS.maxResubmits) {
    return { action: ACTIONS.FAIL, code: "PAYOUT_NOT_CREATED" };
  }

  return { action: ACTIONS.RESUBMIT, attempt: providerAttemptOf(tx) };
}

/**
 * Charge de règlement d'un ordre RELU chez Monerails : même forme qu'un rappel
 * vérifié, montant relu (`amountVerified`) pour le contrôle d'identité.
 */
function settlementPayloadFor(tx, kind, object) {
  return {
    transactionId: String(tx._id),
    reference: tx.reference,
    providerReference: object.id,
    provider: "monerails",
    rail: "mobilemoney",
    eventId: `monerails-sync:${object.id}:${object.status}`,
    eventType: `sync.${kind}.${object.status}`,
    providerStatus: object.status,
    status: object.status,
    amount: object.amount,
    currency: object.currency,
    amountVerified: true,
    verified: true,
    reason: object.failureCode || null,
  };
}

/**
 * Charge d'ÉCHEC constaté par la reprise (aucun ordre chez Monerails). Sans
 * `reference` : le moteur reprendrait sinon notre référence comme référence
 * prestataire. Retrouvée par `transactionId`.
 */
function failurePayloadFor(tx, code) {
  return {
    transactionId: String(tx._id),
    provider: "monerails",
    rail: "mobilemoney",
    eventId: `monerails-sync:${String(tx._id)}:${code}`,
    eventType: `sync.${code}`,
    providerStatus: "failed",
    status: "failed",
    reason: code,
    verified: true,
  };
}

module.exports = {
  ACTIONS,
  FLOW_KINDS,
  SYNC_FLOWS,
  TIMINGS,
  UNSENT_PROVIDER_STATUSES,
  classifyCandidate,
  watchedOrderKind,
  hasFinalVerdict,
  decideSyncAction,
  settlementPayloadFor,
  failurePayloadFor,
  providerAttemptOf,
};
