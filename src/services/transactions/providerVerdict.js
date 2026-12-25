"use strict";

/**
 * QU'EST DEVENU CET ENVOI CHEZ LE PRESTATAIRE ? (2026-12-25)
 *
 * Un envoi parti puis annulé sans réponse écrite ne se rembourse pas à l'aveugle :
 * si le prestataire l'a payé, l'argent sortirait deux fois. On lui demande
 * d'abord (pratique de Stripe : relire l'état de l'objet avant de compenser).
 *
 * Lecture seule. Tout ce qui n'est pas une réponse nette ⇒ pas un feu vert.
 */

const { FLOW_KINDS, TIMINGS } = require("../monerails/monerailsSyncRules");

/** Le back-office attend 15 s : on rend la main avant lui. */
const ASK_TIMEOUT_MS = 8000;

/**
 * Phrases que NOS adaptateurs écrivaient quand aucun prestataire n'était branché :
 * l'ordre était simulé, rien n'est jamais parti. Comparaison exacte.
 */
const SIMULATED_MESSAGES = new Set([
  "Orange mock payout accepted",
  "Wave mock payout accepted",
  "MTN mock payout accepted",
  "Moov mock payout accepted",
  "Visa Direct mock payout accepted",
]);

const executionOf = (tx) => tx?.metadata?.execution || {};

/** `mock` est écrit par l'exécuteur pour tout envoi simulé. */
const wasSimulated = (tx) => {
  const response = executionOf(tx).providerResponse;
  return response?.mock === true || SIMULATED_MESSAGES.has(response?.message);
};

/**
 * Premier prestataire réel branché, Monerails (`f718470`). Avant cette date, PayNoval
 * n'avait aucun contrat avec un opérateur : aucun ordre ne pouvait payer quelqu'un.
 */
const FIRST_PROVIDER_AT = Date.parse("2026-12-14T19:53:00Z");
const beforeAnyProvider = (tx) => new Date(tx?.createdAt).getTime() < FIRST_PROVIDER_AT;

/**
 * Le numéro d'ordre donné PAR le prestataire. Jusqu'au 24 décembre 2026, Tx-Core
 * recopiait dans ce champ la référence `PNV-EXT-…` fabriquée par l'app, dès la
 * création : notre propre numéro ne prouve aucun envoi.
 */
const providerIdOf = (tx) => (tx?.providerReference && tx.providerReference !== tx.reference ? tx.providerReference : null);

/** Trace d'un envoi. Son absence ne prouve rien avant le 24 décembre 2026 : elle n'était écrite qu'après la réponse. */
const hasSubmissionTrace = (tx) => Boolean(executionOf(tx).submittedAt || executionOf(tx).inFlight || providerIdOf(tx));

/**
 * Seul le prestataire qui a REÇU l'ordre peut répondre : « introuvable » ailleurs ne
 * prouve rien. `inFlight` et `uncertain` ne sont écrits que depuis Monerails (le nom
 * du prestataire, lui, n'est jamais enregistré).
 */
const canAskProvider = (tx) => {
  if (tx?.mode !== "live" || FLOW_KINDS[tx.flow] !== "payout" || !tx.reference) return false;
  if (!hasSubmissionTrace(tx)) return !beforeAnyProvider(tx);
  const { inFlight, providerResponse } = executionOf(tx);
  return inFlight === true || typeof providerResponse?.uncertain === "boolean";
};

/** L'envoi sur lequel porte la réponse : elle ne vaut plus s'il a changé. */
const submissionOf = (tx) => [tx?.reference, tx?.providerReference, executionOf(tx).submittedAt, executionOf(tx).startedAt].map((part) => String(part || "")).join("|");

/** Réponse du prestataire → verdict. PURE. */
function verdictOf(tx, read, now) {
  if (read?.outcome !== "ok") return "UNREACHABLE";

  if (!read.found) {
    // Nous avons un numéro d'ordre, il n'en trouve aucun : réponses contradictoires.
    if (providerIdOf(tx)) return "UNCLEAR";
    const { submittedAt, startedAt } = executionOf(tx);
    const attempts = [submittedAt, startedAt, tx.claimedByRecipientAt, tx.createdAt].filter(Boolean);
    const lastAttempt = Math.max(...attempts.map((at) => new Date(at).getTime()));
    return Number.isFinite(lastAttempt) && now - lastAttempt >= TIMINGS.graceMs ? "NOT_SENT" : "PENDING";
  }

  const orders = read.multiple ? read.objects || [] : [read.object];
  if (!orders.length || orders.some((order) => order?.clientReference !== tx.reference)) return "UNCLEAR";

  const statuses = orders.map((order) => order.canonicalStatus);
  if (statuses.includes("completed")) return "PAID";
  return statuses.every((status) => status === "failed") ? "REFUSED" : "PENDING";
}

/**
 * Interroge le prestataire par NOTRE référence, qui rend tous les essais (un
 * identifiant n'en montrerait qu'un). Ne lève pas : une panne est un verdict.
 */
async function readProviderVerdict(tx, { retrieve, now = Date.now(), timeoutMs = ASK_TIMEOUT_MS } = {}) {
  const ask = retrieve || ((args) => require("../../providers/mobilemoney/monerailsAdapter").retrieve(args));
  let timer;
  try {
    const read = await Promise.race([
      ask({ kind: "payout", reference: tx.reference }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("délai dépassé")), timeoutMs);
      }),
    ]);
    return verdictOf(tx, read, now);
  } catch {
    return "UNREACHABLE";
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { beforeAnyProvider, canAskProvider, hasSubmissionTrace, readProviderVerdict, submissionOf, verdictOf, wasSimulated };
