"use strict";

/**
 * Reprise des ordres Monerails : décisions (`monerailsSyncRules.js`) et
 * orchestration (`monerailsSync.js`), sans base ni réseau.
 *
 * Ce qui est figé :
 *   - une relecture indisponible ne décide RIEN ;
 *   - un ordre trouvé n'est jamais renvoyé : réglé sur son statut relu ;
 *   - « non créé » seulement après la grâce, sur une relecture réussie vide ;
 *   - versement incertain : renvoyé avec la MÊME clé, 3 fois au plus, puis échec ;
 *   - encaissement incertain : jamais relancé chez le payeur ;
 *   - liquidité : nouvel essai (clé neuve) toutes les 15 min, échec à 24 h ;
 *   - tout passe par le moteur de règlement et le chemin d'exécution uniques.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  ACTIONS,
  TIMINGS,
  classifyCandidate,
  decideSyncAction,
  settlementPayloadFor,
  failurePayloadFor,
} = require("../../src/services/monerails/monerailsSyncRules");
const {
  syncMonerailsOnce,
  syncDisabledReason,
  refreshWatchedOrder,
  refreshRecentOrders,
  startMonerailsSyncWorker,
} = require("../../src/services/monerails/monerailsSync");

const T0 = Date.parse("2026-12-14T10:00:00Z");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function payoutTx(over = {}) {
  return {
    _id: "tx1",
    reference: "PNV-OUT001",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    mode: "live",
    status: "processing",
    providerReference: null,
    providerStatus: "SUBMISSION_UNCERTAIN",
    metadata: {
      execution: { submittedAt: new Date(T0).toISOString(), providerResponse: { uncertain: true } },
    },
    ...over,
  };
}

const found = (status, canonicalStatus, extra = {}) => ({
  outcome: "ok",
  found: true,
  object: { id: "po_1", status, canonicalStatus, amount: 25000, currency: "XOF", failureCode: null, ...extra },
});
const notFound = { outcome: "ok", found: false };

/* ── Classement ───────────────────────────────────────────────────────────── */

test("classement : incertain, liquidité, périmé — et ce qui n'est PAS repris", () => {
  assert.equal(classifyCandidate(payoutTx(), T0).reason, "uncertain");

  const hold = payoutTx({ metadata: { execution: { submittedAt: T0, providerResponse: { liquidityHold: true } } } });
  assert.equal(classifyCandidate(hold, T0).reason, "liquidity");

  const submitted = payoutTx({ providerReference: "po_1", metadata: { execution: { submittedAt: T0 } } });
  assert.equal(classifyCandidate(submitted, T0 + 10 * MIN), null, "trop récent pour être périmé");
  assert.equal(classifyCandidate(submitted, T0 + 31 * MIN).reason, "stale");

  assert.equal(classifyCandidate(payoutTx({ mode: "sandbox" }), T0), null, "simulation : son propre worker");
  assert.equal(classifyCandidate(payoutTx({ status: "confirmed" }), T0), null);
  assert.equal(classifyCandidate(payoutTx({ flow: "PAYNOVAL_INTERNAL_TRANSFER" }), T0), null);
  assert.equal(
    classifyCandidate(payoutTx({ providerStatus: "AWAITING_RECIPIENT_CLAIM" }), T0),
    null,
    "un transfert non réclamé n'est jamais repris"
  );
  assert.equal(classifyCandidate(payoutTx({ metadata: {} }), T0), null, "jamais soumis");
});

/* ── Décisions ────────────────────────────────────────────────────────────── */

const decide = (tx, retrieval, now) =>
  decideSyncAction({ tx, candidate: classifyCandidate(tx, now), retrieval, now });

test("relecture indisponible : on ne décide RIEN", () => {
  const d = decide(payoutTx(), { outcome: "uncertain" }, T0 + 2 * HOUR);
  assert.equal(d.action, ACTIONS.WAIT);
});

test("ordre trouvé : réglé sur son statut relu, jamais renvoyé", () => {
  assert.equal(decide(payoutTx(), found("succeeded", "completed"), T0 + HOUR).action, ACTIONS.SETTLE);
  assert.equal(decide(payoutTx(), found("failed", "failed"), T0 + HOUR).action, ACTIONS.SETTLE);
  assert.equal(decide(payoutTx(), found("processing", "processing"), T0 + HOUR).action, ACTIONS.RECORD);
});

test("deux ordres pour une référence : signalé, jamais tranché", () => {
  const d = decide(payoutTx(), { outcome: "ok", found: true, multiple: true, objects: [] }, T0 + HOUR);
  assert.deepEqual(d, { action: ACTIONS.ALERT, code: "MONERAILS_DUPLICATE_ORDERS" });
});

test("versement incertain introuvable : grâce, puis renvoi MÊME clé, 3 fois, puis échec", () => {
  assert.equal(decide(payoutTx(), notFound, T0 + 5 * MIN).action, ACTIONS.WAIT, "délai de grâce");

  const resubmit = decide(payoutTx(), notFound, T0 + 11 * MIN);
  assert.equal(resubmit.action, ACTIONS.RESUBMIT);
  assert.equal(resubmit.attempt, 1, "même essai ⇒ même clé d'idempotence");

  const exhausted = payoutTx({
    metadata: {
      execution: { submittedAt: T0, providerResponse: { uncertain: true } },
      monerailsSync: { resubmits: TIMINGS.maxResubmits, lastAttemptAt: new Date(T0) },
    },
  });
  assert.deepEqual(decide(exhausted, notFound, T0 + HOUR), { action: ACTIONS.FAIL, code: "PAYOUT_NOT_CREATED" });
});

test("encaissement incertain introuvable : JAMAIS relancé chez le payeur, échec après la grâce", () => {
  const tx = payoutTx({ flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL" });
  assert.deepEqual(decide(tx, notFound, T0 + 11 * MIN), { action: ACTIONS.FAIL, code: "COLLECTION_NOT_CREATED" });
});

test("liquidité : nouvel essai à clé NEUVE toutes les 15 min, échec et remboursement à 24 h", () => {
  const hold = (sync = {}) =>
    payoutTx({
      metadata: {
        providerAttempt: 2,
        execution: { submittedAt: new Date(T0 + 3 * HOUR), providerResponse: { liquidityHold: true } },
        monerailsSync: { holdSince: new Date(T0), ...sync },
      },
    });

  const wait = decide(hold({ lastAttemptAt: new Date(T0 + 3 * HOUR) }), notFound, T0 + 3 * HOUR + 5 * MIN);
  assert.equal(wait.action, ACTIONS.WAIT);

  const retry = decide(hold({ lastAttemptAt: new Date(T0 + 3 * HOUR) }), notFound, T0 + 3 * HOUR + 16 * MIN);
  assert.equal(retry.action, ACTIONS.RETRY);
  assert.equal(retry.attempt, 3, "essai + 1 ⇒ nouvelle clé");

  // Le début de l'attente est figé : un essai récent ne le repousse pas.
  const timeout = decide(hold({ lastAttemptAt: new Date(T0 + 23 * HOUR) }), notFound, T0 + 24 * HOUR);
  assert.deepEqual(
    { action: timeout.action, code: timeout.code },
    { action: ACTIONS.FAIL, code: "PAYOUT_LIQUIDITY_TIMEOUT" }
  );
});

test("ordre périmé : relu par identifiant ; introuvable = anomalie, bloqué 72 h = anomalie", () => {
  const stale = payoutTx({ providerReference: "po_1", metadata: { execution: { submittedAt: T0 } } });
  assert.equal(decide(stale, { outcome: "refused" }, T0 + HOUR).code, "MONERAILS_ORDER_MISSING");
  assert.equal(decide(stale, found("processing", "processing"), T0 + HOUR).action, ACTIONS.WAIT);
  assert.equal(decide(stale, found("processing", "processing"), T0 + 73 * HOUR).code, "MONERAILS_ORDER_STUCK");
});

test("charges : relecture = montant vérifié ; échec constaté = sans référence prestataire inventée", () => {
  const settle = settlementPayloadFor(payoutTx(), "payout", found("succeeded", "completed").object);
  assert.equal(settle.amountVerified, true);
  assert.equal(settle.providerReference, "po_1");
  assert.equal(settle.eventId, "monerails-sync:po_1:succeeded");

  const fail = failurePayloadFor(payoutTx(), "PAYOUT_NOT_CREATED");
  assert.equal(fail.reference, undefined, "sinon le moteur prendrait notre référence pour celle du prestataire");
  assert.equal(fail.providerReference, undefined);
  assert.equal(fail.transactionId, "tx1");
  assert.equal(fail.status, "failed");
});

/* ── Orchestration ────────────────────────────────────────────────────────── */

function fakeDeps({ txs, retrieval, now = T0 + HOUR, claim = true }) {
  const calls = { settle: [], execute: [], update: [], retrieve: [] };
  return {
    calls,
    deps: {
      findCandidates: async () => txs,
      retrieve: async (args) => {
        calls.retrieve.push(args);
        return typeof retrieval === "function" ? retrieval(args) : retrieval;
      },
      settle: async (payload) => {
        calls.settle.push(payload);
        return { statusCode: 200 };
      },
      execute: async (id) => {
        calls.execute.push(id);
        return { success: true };
      },
      updateSyncState: async (id, set) => {
        calls.update.push({ id, set });
        return claim;
      },
      now: () => now,
    },
  };
}

test("orchestration : un ordre trouvé est réglé par le MOTEUR, sans renvoi", async () => {
  const { deps, calls } = fakeDeps({ txs: [payoutTx()], retrieval: found("succeeded", "completed") });
  const bilan = await syncMonerailsOnce({ deps });

  assert.equal(bilan.settled, 1);
  assert.equal(calls.settle.length, 1);
  assert.equal(calls.execute.length, 0);
  assert.deepEqual(calls.retrieve[0], { kind: "payout", reference: "PNV-OUT001" });
});

test("orchestration : renvoi seulement si l'état a pu être réservé (transaction toujours en cours)", async () => {
  const ok = fakeDeps({ txs: [payoutTx()], retrieval: notFound });
  await syncMonerailsOnce({ deps: ok.deps });
  assert.equal(ok.calls.execute.length, 1);
  assert.equal(ok.calls.update[0].set["metadata.monerailsSync.resubmits"], 1);

  const moved = fakeDeps({ txs: [payoutTx()], retrieval: notFound, claim: false });
  await syncMonerailsOnce({ deps: moved.deps });
  assert.equal(moved.calls.execute.length, 0, "la transaction a changé d'état : on ne renvoie rien");
});

test("orchestration : nouvel essai de liquidité = numéro d'essai posé AVANT l'exécution", async () => {
  const tx = payoutTx({
    metadata: {
      execution: { submittedAt: new Date(T0), providerResponse: { liquidityHold: true } },
    },
  });
  const { deps, calls } = fakeDeps({ txs: [tx], retrieval: notFound, now: T0 + 16 * MIN });
  const bilan = await syncMonerailsOnce({ deps });

  assert.equal(bilan.retried, 1);
  assert.equal(bilan.liquidityHolds, 1);
  assert.equal(calls.update[0].set["metadata.providerAttempt"], 2);
  assert.equal(calls.execute.length, 1);
});

test("orchestration : une erreur sur une transaction n'arrête pas les autres", async () => {
  const txs = [payoutTx({ _id: "a", reference: "PNV-A" }), payoutTx({ _id: "b", reference: "PNV-B" })];
  const { deps, calls } = fakeDeps({
    txs,
    retrieval: (args) => {
      if (args.reference === "PNV-A") throw new Error("boom");
      return found("succeeded", "completed");
    },
  });
  const bilan = await syncMonerailsOnce({ deps });
  assert.equal(bilan.errors, 1);
  assert.equal(bilan.settled, 1);
  assert.equal(calls.settle[0].transactionId, "b");
});

test("démarrage : active dès que l'API Monerails est prête ; sinon la raison est dite", () => {
  const ready = { APP_ENV: "staging", MONERAILS_API_KEY: "mr_test_" + "a".repeat(24) };
  assert.equal(syncDisabledReason(ready), null);
  assert.equal(syncDisabledReason({ ...ready, MONERAILS_SYNC_WORKER: "false" }), "MONERAILS_SYNC_WORKER=false");
  assert.equal(syncDisabledReason({ APP_ENV: "staging" }), "API Monerails non prête");
});

test("câblage : la reprise n'écrit ni grand livre ni registre des rappels, et démarre avec le service", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/services/monerails/monerailsSync.js"), "utf8");
  assert.doesNotMatch(src, /ledgerService|LedgerEntry|TxWalletBalance|claimEvent|provider_webhook_events\b.*insert/);
  assert.match(src, /settleExternalTransaction\(payload\)/);
  assert.match(src, /submitExternalExecution\(\{/);
  assert.match(src, /withCronLock\(\s*JOB_NAME/);

  const server = fs.readFileSync(path.join(__dirname, "../../src/server.js"), "utf8");
  assert.match(server, /monerailsSyncWorker = startMonerailsSyncWorker\(\);/);
  assert.match(server, /monerailsSyncWorker\?\.stop\?\.\(\);/);
});

/* ── Envois interrompus et file complète (2026-12-24) ─────────────────────── */

test("un arrêt en plein envoi est repris : relecture d'abord, même clé ensuite", async () => {
  const interrupted = payoutTx({
    providerStatus: "PROVIDER_SUBMITTING",
    metadata: { execution: { inFlight: true, startedAt: new Date(T0).toISOString() } },
  });
  assert.equal(classifyCandidate(interrupted, T0 + HOUR).reason, "uncertain");

  const paid = fakeDeps({ txs: [interrupted], retrieval: found("succeeded", "completed") });
  await syncMonerailsOnce({ deps: paid.deps });
  assert.equal(paid.calls.settle.length, 1);
  assert.equal(paid.calls.execute.length, 0, "l'ordre existe : on ne renvoie pas");

  const never = fakeDeps({ txs: [interrupted], retrieval: notFound });
  await syncMonerailsOnce({ deps: never.deps });
  assert.equal(never.calls.execute.length, 1);
});

test("un versement prêt mais jamais lancé part après la grâce, un dépôt jamais", () => {
  const claimed = payoutTx({ providerStatus: "CLAIMED_BY_RECIPIENT", claimedByRecipientAt: new Date(T0), metadata: {} });
  assert.equal(classifyCandidate(claimed, T0).submittedAt, T0);

  const approved = payoutTx({
    status: "pending",
    providerStatus: "FUNDS_RESERVED",
    createdAt: new Date(T0 - 48 * HOUR),
    metadata: { review: { decision: "approved", decidedAt: new Date(T0).toISOString() } },
  });
  const candidate = classifyCandidate(approved, T0);
  assert.equal(candidate.submittedAt, T0, "la grâce court depuis l'approbation");
  assert.equal(decideSyncAction({ tx: approved, candidate, retrieval: notFound, now: T0 + MIN }).action, ACTIONS.WAIT);
  assert.equal(decideSyncAction({ tx: approved, candidate, retrieval: notFound, now: T0 + 11 * MIN }).action, ACTIONS.RESUBMIT);

  assert.equal(classifyCandidate(payoutTx({ status: "pending_review", providerStatus: "FUNDS_RESERVED", metadata: {} }), T0), null);
  assert.equal(
    classifyCandidate(payoutTx({ flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL", providerStatus: "FUNDS_RESERVED", metadata: {} }), T0),
    null
  );
});

test("les ordres au-delà de la première page sont relus aussi", async () => {
  const all = Array.from({ length: 5 }, (_, i) => payoutTx({ _id: `t${i}`, reference: `PNV-${i}` }));
  const { deps, calls } = fakeDeps({ txs: [], retrieval: found("succeeded", "completed") });
  deps.findCandidates = async (limit, afterId) => {
    const from = afterId ? all.findIndex((t) => t._id === afterId) + 1 : 0;
    return all.slice(from, from + limit);
  };
  const bilan = await syncMonerailsOnce({ deps, limit: 2 });

  assert.equal(bilan.settled, 5);
  assert.deepEqual(calls.settle.map((s) => s.transactionId), ["t0", "t1", "t2", "t3", "t4"]);
});

/* ── Ordre regardé par son client (2026-12-26) ────────────────────────────── */

const depositTx = (id, over = {}) => ({
  _id: id,
  reference: `PNV-${id}`,
  flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  mode: "live",
  status: "processing",
  providerReference: "col_1",
  providerStatus: "requires_otp",
  metadata: { execution: { submittedAt: new Date(T0).toISOString(), providerResponse: {} } },
  ...over,
});

function watcher(retrieval) {
  const state = { now: T0, reads: 0, settled: [] };
  const deps = {
    now: () => state.now,
    retrieve: async (args) => {
      state.reads += 1;
      state.asked = args;
      return typeof retrieval === "function" ? retrieval() : retrieval;
    },
    settle: async (payload) => state.settled.push(payload),
  };
  return { state, watch: (tx, options = {}) => refreshWatchedOrder(tx, { deps, disabled: null, ...options }) };
}

test("⚠️ dépôt validé, aucun rappel : réglé dès que le client le regarde, par le moteur unique", async () => {
  const { state, watch } = watcher(found("succeeded", "completed", { id: "col_1", amount: 10000 }));
  const tx = depositTx("w1");
  assert.equal(await watch(tx), true);
  assert.deepEqual(state.asked, { kind: "collection", providerReference: "col_1" });
  assert.equal(state.settled.length, 1);
  assert.equal(state.settled[0].amountVerified, true, "montant relu, contrôlé par l'identité du règlement");
  assert.equal(state.settled[0].eventId, "monerails-sync:col_1:succeeded", "même événement que le tour périodique");
});

test("ordre regardé : aucun verdict final ⇒ rien n'est écrit", async () => {
  for (const [i, reply] of [
    found("processing", "processing"),
    found("requires_otp", "processing"),
    { outcome: "uncertain" },
    { outcome: "refused" },
    notFound,
    { outcome: "ok", found: true, multiple: true, objects: [] },
  ].entries()) {
    const { state, watch } = watcher(reply);
    assert.equal(await watch(depositTx(`v${i}`)), false);
    assert.deepEqual(state.settled, []);
  }
});

test("ordre regardé : une relecture au plus toutes les 5 s, et une panne ne remonte jamais", async () => {
  const { state, watch } = watcher(found("processing", "processing"));
  const tx = depositTx("g1");
  await Promise.all([watch(tx), watch(tx), watch(tx)]);
  assert.equal(state.reads, 1);
  state.now += 5000;
  await watch(tx);
  assert.equal(state.reads, 2);

  const broken = watcher(() => { throw new Error("réseau"); });
  assert.equal(await broken.watch(depositTx("g2")), false);
});

test("ordre regardé : cinq relectures en même temps au plus", async () => {
  const release = [];
  const { state, watch } = watcher(() => new Promise((resolve) => release.push(() => resolve({ outcome: "uncertain" }))));
  const all = Array.from({ length: 8 }, (_, i) => watch(depositTx(`p${i}`)));
  assert.equal(state.reads, 5);
  release.forEach((go) => go());
  await Promise.all(all);
});

test("jamais relu : simulation, opération finie, envoi incertain ou en cours, attente de solde, transfert interne, reprise éteinte", async () => {
  const { state, watch } = watcher(found("succeeded", "completed"));
  const execution = (extra) => ({ metadata: { execution: { submittedAt: T0, ...extra } } });
  for (const [i, over] of [
    { mode: "sandbox" },
    { status: "confirmed" },
    { providerReference: null },
    execution({ inFlight: true }),
    execution({ providerResponse: { liquidityHold: true } }),
    { providerStatus: "AWAITING_RECIPIENT_CLAIM" },
    { flow: "PAYNOVAL_INTERNAL_TRANSFER" },
  ].entries()) {
    assert.equal(await watch(depositTx(`n${i}`, over)), false, JSON.stringify(over));
  }
  assert.equal(await watch(depositTx("off"), { disabled: "MONERAILS_SYNC_WORKER=false" }), false);
  assert.equal(state.reads, 0);
});

/* ── App fermée : ordres récents (2026-12-26) ─────────────────────────────── */

function recent(orders, retrieval) {
  const { state } = watcher();
  const deps = {
    now: () => state.now,
    findRecentOrders: async (since) => {
      state.since = since;
      return typeof orders === "function" ? orders() : orders;
    },
    retrieve: async ({ providerReference }) => {
      state.reads += 1;
      return retrieval(providerReference);
    },
    settle: async (payload) => state.settled.push(payload.transactionId),
  };
  return { state, run: (options = {}) => refreshRecentOrders({ deps, disabled: null, ...options }) };
}

test("⚠️ app fermée : dépôt, retrait et transfert récents réglés sans attendre 30 minutes", async () => {
  const orders = [
    depositTx("r1", { providerReference: "ok1" }),
    payoutTx({ _id: "r2", mode: "live", status: "processing", providerReference: "ok2" }),
    depositTx("r3", { providerReference: "wait" }),
    depositTx("r4", { providerReference: "boom" }),
    depositTx("r5", { providerReference: "ok5" }),
  ];
  const { state, run } = recent(orders, (ref) => {
    if (ref === "boom") throw new Error("réseau");
    return ref === "wait" ? found("processing", "processing") : found("succeeded", "completed", { id: ref });
  });
  assert.equal(await run(), 3);
  assert.deepEqual(state.settled, ["r1", "r2", "r5"], "l'ordre en panne n'arrête pas les suivants");
  assert.ok(T0 - state.since > 30 * MIN, "la fenêtre rejoint le tour périodique, sans trou");
});

test("ordres récents : un seul passage à la fois, base en panne sans exception, reprise éteinte", async () => {
  let release;
  const slow = recent(() => new Promise((resolve) => { release = () => resolve([]); }), () => notFound);
  const first = slow.run();
  const other = recent([depositTx("o1")], () => found("succeeded", "completed"));
  assert.equal(await other.run(), 0);
  assert.equal(other.state.reads, 0);
  release();
  await first;

  const broken = recent(() => { throw new Error("base"); }, () => notFound);
  assert.equal(await broken.run(), 0);
  assert.equal(await other.run({ disabled: "éteinte" }), 0);
  assert.equal(await other.run(), 1, "libre de nouveau");
});

test("le démarrage lance la relecture des ordres récents, l'arrêt la coupe", async () => {
  let runs = 0;
  const worker = startMonerailsSyncWorker({
    env: { APP_ENV: "staging", MONERAILS_API_KEY: "mr_test_abcdefghijklmnop" },
    runOnce: async () => {},
    runCosts: async () => {},
    recentMs: 5,
    runRecent: () => { runs += 1; },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  worker.stop();
  const seen = runs;
  assert.ok(seen >= 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runs, seen);
});
