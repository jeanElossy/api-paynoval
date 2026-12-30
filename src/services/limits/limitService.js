"use strict";

/**
 * ============================================================================
 * PLAFONDS — POINT D'ENTRÉE UNIQUE (2026-10-17)
 * ============================================================================
 *
 * Deux questions, une seule source de vérité :
 *
 *   checkLimit       l'opération passe-t-elle ? (appelé par `middleware/aml.js`
 *                    à l'initiation — c'est lui qui REFUSE) ;
 *   describeLimits   que voit le client ? (`GET /api/v1/limits`, écran « Mes
 *                    plafonds » et montant disponible avant confirmation).
 *
 * Les deux lisent la MÊME politique et le MÊME cumul : ce que l'écran annonce
 * est exactement ce que le serveur appliquera. Chez Wise, l'écran « Limits »
 * et le refus disent le même chiffre — c'est la condition pour qu'un client
 * comprenne un refus.
 *
 * `assertWithinLimits` (2026-12-23) refait le même contrôle au moment où
 * l'argent est réservé : des envois simultanés passent tous `checkLimit`, aucun
 * ne doit dépasser ici.
 */

const createError = require("http-errors");

const { RAILS_BY_OPERATION, OPERATIONS, catalogOperation, catalogRail } = require("./limitCatalog");
const { LIMIT_CODES, LimitError, describeLimitRefusal, describeUsage, evaluateLimit, resolveLimit } = require("./limitPolicy");
const { computeUsage, loadUsageRows } = require("./limitUsage");
const { applyNewPhone, describeNewPhone, readNewPhone, withNewPhone } = require("./newPhoneLimit");
const { getLimitPolicyService } = require("./limitPolicyService");
const { readAccountLimits, applyAccountLimits, applyReviewLimits } = require("./accountLimits");

/**
 * Ce que le COMPTE change aux plafonds, lu dans la base Users (écrite par le
 * backend) : ses plafonds propres, la période d'un nouveau téléphone, et la
 * réduction décidée par la conformité (`ClientRiskProfile.restricted`). Lecture
 * native, projection minimale. Introuvable ou illisible ⇒ lève : l'appelant
 * refuse (règle B.2). Un client pas encore noté n'a pas de réduction.
 */
async function defaultLoadAccount(userId) {
  const { getUsersConn } = require("../../config/db");
  const mongoose = require("mongoose");
  const unreadable = () => Object.assign(new Error("Compte illisible pour ses plafonds."), { code: "LIMIT_ACCOUNT_UNREADABLE" });
  if (!mongoose.isValidObjectId(String(userId))) throw unreadable();
  const _id = new mongoose.Types.ObjectId(String(userId));
  const conn = getUsersConn();
  const [doc, risk] = await Promise.all([
    conn.collection("users").findOne({ _id }, { projection: { limits: 1, currency: 1, newPhoneSince: 1, newPhoneUntil: 1 } }),
    conn.collection("clientriskprofiles").findOne({ user: _id }, { projection: { restricted: 1 } }),
  ]);
  if (!doc || (risk && typeof risk.restricted !== "boolean")) throw unreadable();
  return {
    restricted: Boolean(risk?.restricted),
    limits: readAccountLimits(doc.limits, doc.currency),
    newPhoneSince: doc.newPhoneSince ?? null,
    newPhoneUntil: doc.newPhoneUntil ?? null,
  };
}

/** Politique, puis plafonds du compte, puis réduction : le refus et l'écran lisent la même valeur. */
const effectiveLimit = (policyLimit, account) =>
  applyReviewLimits(applyAccountLimits(policyLimit, account?.limits ?? null), policyLimit, account?.restricted === true);

function defaultModels() {
  const { getTxConn } = require("../../config/db");
  const conn = getTxConn();
  return {
    Transaction: conn.models.Transaction || require("../../models/Transaction")(conn),
    CagnotteSettlement: conn.models.CagnotteSettlement || require("../../models/CagnotteSettlement")(conn),
  };
}

function createLimitService({ policyService = null, models = null, now = () => Date.now(), loadAccount = defaultLoadAccount } = {}) {
  const policy = () => policyService || getLimitPolicyService();
  const resolveModels = () => models || defaultModels();

  /**
   * L'opération d'un appel. Un transfert PayNoval → PayNoval est le seul
   * mouvement possible sur le rail interne : `TRANSFER` n'y est pas une
   * supposition. Sur un rail externe, un type absent est REFUSÉ.
   */
  function resolveOperation(declared, rail) {
    const op = catalogOperation(declared);
    if (op) return op;
    if (catalogRail(rail) === "paynoval") return "TRANSFER";
    return null;
  }

  async function checkLimit({ userId, operation, rail, currency, amount, transactionId = null, session = null }) {
    const active = await policy().getActivePolicy();
    const op = resolveOperation(operation, rail);
    const policyLimit = resolveLimit(active.limits, { operation: op, rail, currency });
    const account = await loadAccount(userId);
    const limit = effectiveLimit(policyLimit, account);

    const { Transaction, CagnotteSettlement } = resolveModels();
    const at = now();
    const loaded = await loadUsageRows({ userId, now: at, Transaction, CagnotteSettlement, session });
    const rows = transactionId ? loaded.filter((row) => String(row._id) !== String(transactionId)) : loaded;
    const usage = computeUsage(rows, { operation: limit.operation, rail: limit.rail, currency: limit.currency, now: at });

    const period = readNewPhone(account, at);
    const newPhone = period && describeNewPhone(period, { limits: active.limits, currency: limit.currency, rows });

    return {
      ...applyNewPhone(evaluateLimit(limit, usage, amount), newPhone, amount),
      policyVersion: active.version,
      policySource: active.source,
      limitSources: limit.sources,
    };
  }

  /**
   * Plafonds et consommation du compte pour une devise : une entrée par
   * (opération, rail) que la politique couvre dans cette devise. Le cumul est
   * lu UNE fois pour toutes les entrées.
   */
  async function describeLimits({ userId, currency }) {
    const iso = String(currency || "").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(iso)) {
      throw new LimitError(LIMIT_CODES.UNDEFINED, "Devise requise (ISO 4217).", { currency: currency || null });
    }

    const active = await policy().getActivePolicy();
    const { Transaction, CagnotteSettlement } = resolveModels();
    const at = now();
    const rows = await loadUsageRows({ userId, now: at, Transaction, CagnotteSettlement });
    const account = await loadAccount(userId);
    const period = readNewPhone(account, at);
    const newPhone = period && describeNewPhone(period, { limits: active.limits, currency: iso, rows });

    const limits = [];
    for (const operation of OPERATIONS) {
      for (const rail of RAILS_BY_OPERATION[operation]) {
        if (!active.limits?.[operation]?.[rail]?.[iso]) continue;
        const limit = effectiveLimit(resolveLimit(active.limits, { operation, rail, currency: iso }), account);
        const usage = computeUsage(rows, { operation, rail, currency: iso, now: at });
        // The screen says WHERE each ceiling comes from ("set for your account").
        limits.push({ ...withNewPhone(describeUsage(limit, usage), newPhone), sources: limit.sources });
      }
    }

    return { currency: iso, policyVersion: active.version, policySource: active.source, limits, newPhone };
  }

  /**
   * Dernière barrière, à appeler DANS la transaction Mongo, APRÈS la réservation
   * des fonds. Des envois simultanés passent tous `checkLimit` : rien n'est
   * encore écrit. Ici, ils ont écrit le même portefeuille ; MongoDB rejoue le
   * perdant, qui voit alors le gagnant. `transactionId` : l'opération en cours,
   * déjà écrite, à ne pas compter deux fois. Une erreur de lecture remonte telle
   * quelle : c'est elle qui déclenche le rejeu.
   *
   * Sans transaction Mongo réelle (deux clients, `MONGO_SHARE_CLIENT=off`), un
   * refus après la réservation laisserait l'argent bloqué : les appelants
   * contrôlent alors AVANT toute écriture.
   */
  async function assertWithinLimits({ userId, operation, rail, currency, amount, transactionId = null, session = null }) {
    let verdict;
    try {
      verdict = await checkLimit({ userId, operation, rail, currency, amount, transactionId, session });
    } catch (error) {
      if (!(error instanceof LimitError)) throw error;
      throw createError(403, "Opération non autorisée : aucun plafond n'est défini pour cette opération.", { code: error.code });
    }
    if (verdict.allowed) return;
    const currencyCode = verdict.view.currency;
    throw createError(403, describeLimitRefusal(verdict, currencyCode), {
      code: verdict.code,
      // Mêmes champs que le refus d'`aml.js` : l'app écrit la même phrase.
      details: { currencyCode, limit: verdict.limit, remaining: verdict.remaining, releasesAt: verdict.releasesAt },
    });
  }

  return { checkLimit, describeLimits, resolveOperation, assertWithinLimits };
}

let shared = null;
const getLimitService = () => {
  if (!shared) shared = createLimitService();
  return shared;
};

module.exports = { createLimitService, getLimitService };
