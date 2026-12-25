"use strict";

const createError = require("http-errors");

const runtime = require("../shared/runtime");
const { canTransition } = require("../../transactionStateMachine");
const { returnOutboundFundsOnFailure, resolveSourceCurrency } = require("../shared/outboundFailureFunds");
const { notifyTransactionEvent } = require("../transactionNotificationService");
const { resolveExecutor } = require("../providers/providerExecutorRegistry");

const { requireMode } = require("../../../utils/accountMode");

const {
  startTxSession,
  maybeSessionOpts,
  runInTransaction,
} = runtime;

/**
 * `Transaction` est lié PARESSEUSEMENT : le déstructurer ici résolvait la
 * connexion Mongo au chargement du fichier. Les sites d'appel sont inchangés.
 */
const { Transaction } = runtime.lazyModels(["Transaction"]);

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * RÈGLE B.4 — ON NE PERSISTE JAMAIS LE CORPS BRUT D'UN PRESTATAIRE
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `tx.metadata.execution.providerResponse` recevait `result.raw`, c'est-à-dire
 * le corps de réponse HTTP de l'opérateur, tel quel :
 *
 *     providerResponse: result?.raw || null,   // ← la faute
 *
 * `raw` porte ce que l'opérateur veut bien y mettre. Sur un rail mobile money :
 * numéro de téléphone et nom du bénéficiaire. Sur un rail carte : les quatre
 * derniers chiffres, parfois l'empreinte du moyen de paiement.
 *
 * Deux aggravations rendaient ce site pire que celui du registre de webhooks,
 * déjà corrigé (`services/webhooks/webhookEventStore.js`) :
 *
 *   1. `provider_webhook_events` a un TTL de 90 jours. **Une transaction ne
 *      s'efface jamais.** La donnée était donc conservée sans limite de durée ;
 *   2. `tx.metadata` est un champ de premier niveau du document de transaction,
 *      rendu par les routes d'administration et repris dans les exports.
 *
 * Ce que fait le correctif — c'est la pratique des plateformes de paiement, et
 * elle tient en une phrase : **on conserve le VERDICT, jamais la RÉPONSE.**
 * Rien de ce qui est gardé ici ne vient de `raw` ; tout vient des champs que
 * l'adapter a déjà normalisés, et qui sont les seuls dont un diagnostic a
 * besoin — « qu'a répondu le prestataire », pas « qu'a-t-il dit de mon client ».
 *
 * ⚠️ NE PAS RAJOUTER `raw` À CETTE LISTE, sous aucun prétexte de diagnostic.
 * Le besoin de déboguer se couvre par un journal éphémère, pas par un champ
 * persistant sans TTL. C'est exactement le raisonnement tenu en
 * `models/ProviderWebhookEvent.js` : « rien de tout cela n'est nécessaire pour
 * rejouer une décision ».
 */
/**
 * ⚠️ CETTE LISTE EST CALIBRÉE SUR CE QUE REND UN **EXÉCUTEUR**, pas un adapter.
 *
 * Première version : `["ok","provider","providerReference","externalStatus",
 * "status","errorCode"]` — la forme d'un *adapter*. Or l'objet qui arrive ici
 * vient d'un *exécuteur* (`providers/cardExecutor.js`,
 * `providers/mobilemoneyExecutor.js`), qui rend `{ok, mock, errorCode,
 * errorMessage, providerStatus, providerReference, raw}`. Cinq des six champs
 * retenus étaient donc TOUJOURS `undefined` : la fuite était bien fermée, mais
 * le « verdict » conservé se réduisait à `providerReference`.
 *
 * Une liste blanche qui ne retient rien protège parfaitement et n'apprend rien.
 * Corrigé le 2026-09-09 en la reposant sur la forme réelle.
 *
 * `mock` y figure délibérément : c'est le seul champ qui distingue une
 * référence prestataire FABRIQUÉE en mode simulé d'une référence réelle. C'est
 * un booléen normalisé — aucune donnée personnelle — et son absence rendait un
 * règlement fictif indiscernable d'un vrai sur le document de transaction.
 */
const EXECUTION_RESULT_FIELDS = Object.freeze([
  "ok",
  "mock",
  "provider",
  "providerReference",
  "providerStatus",
  "externalStatus",
  "status",
  "errorCode",
  // Monerails (2026-12-14) : booléens normalisés — issue inconnue à relire,
  // versement en attente de liquidité. Ils seront lus par le rattrapage des
  // ordres Monerails (lot suivant). Aucune donnée personnelle.
  "uncertain",
  "liquidityHold",
  // Raison d'un refus (2026-12-25) : noms techniques à la forme vérifiée par
  // l'exécuteur (`refusalFacts`), lus par la fiche du back-office.
  "providerCode",
  "providerParam",
  "providerHttpStatus",
  "providerRequestId",
]);

/** Bornes identiques à celles du registre de webhooks (`lastError`, 300). */
const MAX_MESSAGE_LENGTH = 300;

function truncateMessage(value) {
  if (value === undefined || value === null) return null;

  const text = String(value).trim();
  if (!text) return null;

  return text.length > MAX_MESSAGE_LENGTH
    ? text.slice(0, MAX_MESSAGE_LENGTH)
    : text;
}

/**
 * @param {object|null|undefined} result résultat rendu par l'adapter.
 * @returns {object|null} le verdict normalisé, sans aucun champ issu de `raw`.
 */
function sanitizeExecutionResult(result) {
  if (!result || typeof result !== "object") return null;

  const kept = {};

  for (const field of EXECUTION_RESULT_FIELDS) {
    const value = result[field];
    if (value !== undefined) kept[field] = value;
  }

  const message = truncateMessage(result.message ?? result.errorMessage);
  if (message) kept.message = message;

  return kept;
}

function canUseSession() {
  if (typeof runtime.canUseSharedSession === "function") {
    return runtime.canUseSharedSession();
  }

  return Boolean(runtime.CAN_USE_SHARED_SESSION);
}

function safeEndSession(session) {
  try {
    if (session && typeof session.endSession === "function") {
      session.endSession();
    }
  } catch (_) {}
}

/**
 * ============================================================================
 * SOUMISSION AU PRESTATAIRE — L'APPEL RÉSEAU EST HORS TRANSACTION
 * ============================================================================
 *
 * CORRECTIF. Cette fonction ouvrait une transaction Mongo puis appelait
 * `resolved.execute()` A L'INTERIEUR — c'est-a-dire un `axios.post` vers Wave,
 * Orange, Stripe ou une banque, transaction ouverte.
 *
 * Tant que les transactions etaient inactives (deux clients Mongo distincts),
 * c'etait sans consequence. Depuis qu'elles sont reelles, c'est un risque de
 * perte d'argent : MongoDB tue toute transaction depassant
 * `transactionLifetimeLimitSeconds` (60 s par defaut). Un prestataire lent, et
 * le virement part chez lui pendant que la base annule tout — argent sorti,
 * aucune trace en base.
 *
 * Ni Stripe ni Wise ne placent un appel reseau dans une transaction. La forme
 * correcte est en trois temps, et c'est celle appliquee ici :
 *
 *   1. lecture et verifications — aucune transaction, ce sont des lectures ;
 *   2. APPEL PRESTATAIRE — hors transaction, donc sans verrou tenu ;
 *   3. persistance du resultat — transaction courte, purement locale.
 *
 * Corollaire assume : l'etape 2 n'est jamais rejouee automatiquement. Un rejeu,
 * ici, voudrait dire payer deux fois.
 */

/** États d'où un ordre peut partir chez le prestataire. */
const SUBMITTABLE_STATUSES = Object.freeze(["pending", "processing"]);

/** Un envoi « en cours » plus vieux que ceci appartient à un processus mort. */
const SUBMISSION_LEASE_MS = 10 * 60 * 1000;

/**
 * Le filtre de PRISE de l'envoi. Pur.
 *
 * Un premier envoi n'est possible que si aucun envoi n'est en cours. Une
 * REPRISE (`resume`, réservée à la relecture Monerails) peut aussi reprendre un
 * envoi abandonné : elle rejoue avec la même clé d'idempotence.
 */
function submissionClaimFilter({ tx, resume = false, now = Date.now() }) {
  const free = { "metadata.execution.inFlight": { $ne: true } };
  const abandoned = {
    "metadata.execution.inFlight": true,
    "metadata.execution.startedAt": { $lte: new Date(now - SUBMISSION_LEASE_MS).toISOString() },
  };

  return {
    _id: tx._id,
    status: tx.status,
    fundsCaptured: { $ne: true },
    beneficiaryCredited: { $ne: true },
    reserveReleased: { $ne: true },
    ...(resume ? { $or: [free, abandoned] } : free),
  };
}

/**
 * LE VERROU AVANT L'APPEL (2026-12-24). L'ordre partait pendant que la
 * transaction était encore `pending` : l'expéditeur pouvait l'annuler au même
 * instant, sa réserve lui revenait et le prestataire payait quand même. Et rien
 * n'empêchait deux envois simultanés.
 *
 * Ici, UNE mise à jour conditionnelle passe la transaction à `processing`
 * (d'où l'annulation est interdite) et note l'envoi AVANT l'appel : si le
 * processus meurt pendant l'appel, la relecture Monerails sait qu'un ordre est
 * peut-être parti. Pratique de Stripe : l'intention est écrite avant l'effet.
 */
async function claimSubmission({ tx, resume, now = Date.now() }) {
  const claimed = await Transaction.findOneAndUpdate(
    submissionClaimFilter({ tx, resume, now }),
    {
      $set: {
        status: "processing",
        providerStatus: "PROVIDER_SUBMITTING",
        "metadata.execution.inFlight": true,
        "metadata.execution.startedAt": new Date(now).toISOString(),
      },
    },
    { returnDocument: "after" }
  );

  if (!claimed) {
    throw createError(409, "Cette opération est déjà en cours de traitement.", {
      code: "EXECUTION_ALREADY_CLAIMED",
    });
  }

  return claimed;
}

async function submitExternalExecution({ req, transactionId, resume = false }) {
  /* 1. Lecture et verifications ------------------------------------------- */

  const current = await Transaction.findById(transactionId);

  if (!current) {
    throw createError(404, "Transaction introuvable");
  }

  /**
   * MODE DE SIMULATION (2026-10-06) — AUCUNE BRANCHE ICI.
   *
   * Une transaction sandbox suit EXACTEMENT ce chemin : l'exécuteur passe son
   * `mode` à la fabrique (`providerSelector.getProviderAdapter`), qui rend
   * l'adapter de simulation. L'ancien raccourci Apple Review — marquer la
   * transaction « confirmée » sans exécuteur ni règlement — est retiré : il
   * faisait de la simulation un chemin parallèle, sans frais ni grand livre.
   *
   * Le mode est EXIGÉ avant tout appel : une transaction au mode illisible ne
   * part chez aucun prestataire (règle B.2).
   */
  requireMode(current.mode, `transaction ${String(current._id)}`);

  /**
   * GARDE EN PROFONDEUR (2026-11-04) : un transfert vers un tiers qui attend
   * encore la réclamation de son destinataire (code SMS + réponse) ne part
   * JAMAIS chez le prestataire, quel que soit l'appelant. Seul
   * `transferClaims/claimService.claim` lève cet état, sous verrou.
   */
  if (current.providerStatus === "AWAITING_RECIPIENT_CLAIM") {
    throw createError(409, "Transfert en attente de la confirmation du destinataire.", {
      code: "AWAITING_RECIPIENT_CLAIM",
    });
  }

  /**
   * SEULS `pending` ET `processing` PARTENT (2026-12-24). Une transaction en
   * revue anti-blanchiment partait quand même chez le prestataire : la revue
   * arrivait après l'argent. Annulée, échouée, verrouillée : même refus.
   */
  if (!SUBMITTABLE_STATUSES.includes(String(current.status || ""))) {
    throw createError(409, "Cette opération n'est pas dans un état qui permet son envoi.", {
      code: "TRANSACTION_NOT_SUBMITTABLE",
    });
  }

  const resolved = resolveExecutor({
    flow: current.flow,
    provider: current.provider,
  });

  if (!resolved || typeof resolved.execute !== "function") {
    throw createError(400, `Aucun executor trouve pour le flow ${current.flow}`);
  }

  const claimed = await claimSubmission({ tx: current, resume });

  if (!claimed.provider && resolved.provider) {
    claimed.provider = resolved.provider;
  }

  /* 2. Appel prestataire — HORS TRANSACTION -------------------------------- */

  const result = await callProvider({ req, claimed, resolved });

  /* 3. Persistance du resultat — transaction courte ------------------------ */

  return persistOutcome({ claimed, resolved, result });
}

/**
 * L'appel, et ce que vaut une erreur LEVÉE :
 *   - avant l'envoi (`afterSend` absent) : rien n'est parti ⇒ refus, l'argent
 *     est rendu tout de suite ;
 *   - pendant l'envoi : issue INCERTAINE ⇒ l'argent reste réservé et la
 *     relecture chez le prestataire tranche. Jamais un second envoi à l'aveugle.
 * En simulation, aucun prestataire n'existe : une erreur est toujours un refus.
 */
async function callProvider({ req, claimed, resolved }) {
  try {
    return await resolved.execute({ req, transaction: claimed });
  } catch (err) {
    const uncertain = err?.afterSend === true && claimed.mode !== "sandbox";

    runtime.logger?.error?.("[submitExternalExecution] envoi au prestataire interrompu", {
      marqueur: uncertain ? "EXECUTION_UNCERTAIN" : "EXECUTION_NOT_SENT",
      transactionId: String(claimed._id),
      reference: claimed.reference || null,
      provider: resolved.provider || claimed.provider || null,
      message: err?.message || String(err),
      consequence: uncertain
        ? "issue inconnue : fonds gardés réservés jusqu'à la relecture chez le prestataire"
        : "rien n'est parti : l'opération échoue et les fonds sont rendus",
    });

    return {
      ok: uncertain,
      uncertain,
      providerStatus: uncertain ? "SUBMISSION_UNCERTAIN" : "FAILED",
      errorCode: String(err?.code || (uncertain ? "PROVIDER_CALL_FAILED" : "PROVIDER_NOT_REACHED")),
    };
  }
}

/** Statuts qu'un rappel ou une reprise peut avoir posés pendant l'appel. */
const STILL_SUBMITTING = Object.freeze(["pending", "processing"]);

/**
 * Écrit l'issue de l'appel sur la transaction RELUE sous session : un rappel du
 * prestataire a pu la régler pendant l'appel, et son verdict prime.
 */
async function persistOutcome({ claimed, resolved, result }) {
  const refusParLePrestataire = result?.ok === false;
  const session = await startTxSession();

  try {
    const tx = await runInTransaction(session, async (activeSession) => {
      const sessOpts = maybeSessionOpts(activeSession);
      const fresh = await Transaction.findById(claimed._id).session(sessOpts.session || null);
      if (!fresh) throw createError(404, "Transaction introuvable");

      const failedByProvider = applyOutcome({ tx: fresh, resolved, result, refusParLePrestataire });

      if (failedByProvider) {
        await returnOutboundFundsOnFailure({ tx: fresh, session: activeSession });
      }

      await fresh.save(sessOpts);

      if (failedByProvider) {
        await notifyTransactionEvent(fresh, "failed", activeSession, resolveSourceCurrency(fresh));
      }

      return fresh;
    });

    return {
      success: true,
      transactionId: tx._id.toString(),
      status: tx.status,
      providerStatus: tx.providerStatus,
      providerReference: tx.providerReference,
      provider: tx.provider || resolved.provider || null,
      // Déjà passée en liste blanche par l'exécuteur (`providers/nextAction`).
      nextAction: result?.nextAction || null,
    };
  } finally {
    safeEndSession(session);
  }
}

/** Pose l'issue sur le document, sans rien écrire en base. Rend `true` si l'opération vient d'échouer. */
function applyOutcome({ tx, resolved, result, refusParLePrestataire }) {
  const settledMeanwhile = !STILL_SUBMITTING.includes(String(tx.status || ""));

  if (!tx.provider && resolved.provider) tx.provider = resolved.provider;

  tx.providerReference = tx.providerReference || result?.providerReference || null;

  tx.metadata = {
    ...(tx.metadata || {}),
    execution: {
      ...(tx.metadata?.execution || {}),
      inFlight: false,
      submittedAt: new Date().toISOString(),
      resolvedProvider: resolved.provider || tx.provider || null,
      providerResponse: sanitizeExecutionResult(result),
    },
  };

  if (settledMeanwhile) return false;

  tx.providerStatus = result?.providerStatus || "PROVIDER_SUBMITTED";

  /**
   * ═══════════════════════════════════════════════════════════════════════
   * LE VERDICT DU PRESTATAIRE DÉCIDE DU STATUT — RÈGLE B.2, ÉCHEC EN FERMETURE
   * ═══════════════════════════════════════════════════════════════════════
   *
   * Ce bloc écrivait `pending → processing` SANS CONDITION :
   *
   *     if (tx.status === "pending") { tx.status = "processing"; }
   *
   * Un refus explicite du prestataire — `ok: false`, `externalStatus:
   * "FAILED"` — produisait donc une transaction « en cours », fonds
   * immobilisés chez l'expéditeur, jusqu'au `SETTLEMENT_TIMEOUT` de 6 h
   * (`services/reconciliation/providerReconciliationRules.js`). L'information
   * était pourtant disponible immédiatement.
   *
   * Ce n'était pas un cas de bord : `visaDirectAdapter` refuse TOUT
   * encaissement tant que `VISA_DIRECT_COLLECT_ENABLED` n'est pas posée, par
   * `failResult`. Tout dépôt par carte empruntait ce chemin.
   *
   * ⚠️ ON NE DEVINE PAS LE REFUS À PARTIR DU STATUT TEXTUEL. `ok` est le seul
   * champ dont la sémantique est décidée par NOUS (les adapters le posent
   * explicitement) ; `externalStatus` est du vocabulaire prestataire, et
   * chacun a le sien. Se fier au texte serait reconduire la faute sous une
   * autre forme.
   *
   * La transition passe par la machine à états plutôt que d'écrire `status`
   * en direct : `processing → failed` est déclarée, et un refus sur un état
   * qui ne l'admet pas doit rester bruyant plutôt que silencieux.
   */
  if (!refusParLePrestataire) {
    if (tx.status === "pending") tx.status = "processing";
    return false;
  }

  tx.providerStatus = result?.providerStatus || "FAILED";
  // `failure.reason`, que l'application lit : `failureReason`, jamais déclaré au
  // modèle, était jeté en silence à l'écriture (2026-12-24).
  tx.failure = {
    ...(tx.failure || {}),
    failedAt: new Date(),
    providerResult: "FAILED",
    reason: result?.errorCode || "PROVIDER_REFUSED",
  };

  if (canTransition(tx.status, "failed")) {
    /**
     * REFUS À LA SOUMISSION : LES FONDS SONT RENDUS (2026-12-12), dans la même
     * transaction Mongo que le statut (`persistOutcome`). Le document est relu à
     * chaque passage de `runInTransaction` : un rejeu repart de l'état en base.
     */
    tx.status = "failed";
    return true;
  }

  runtime.logger?.error?.(
    "[submitExternalExecution] refus prestataire sur un statut qui n'admet pas failed",
    {
      txId: String(tx._id),
      reference: tx.reference || null,
      statut: tx.status,
      provider: resolved.provider || tx.provider || null,
      errorCode: result?.errorCode || null,
      consequence:
        "le statut n'a PAS été changé : la transaction reste dans son état " +
        "courant et doit être traitée à la main",
    }
  );
  return false;
}

module.exports = {
  submitExternalExecution,
  sanitizeExecutionResult,
  submissionClaimFilter,
  SUBMITTABLE_STATUSES,
  SUBMISSION_LEASE_MS,
};
