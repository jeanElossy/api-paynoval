"use strict";

/**
 * ============================================================================
 * PLAFOND DE CONSULTATIONS PARTAGÉ (2026-12-13)
 * ============================================================================
 *
 * Un SEUL compteur par compte (20 / heure) pour toutes les consultations du
 * nom d'un titulaire : celles de la route `/payout-recipients/verify` ET
 * celles que l'initiation d'un transfert fait elle-même quand aucun ticket
 * valable n'accompagne la demande. Avant, la consultation de l'initiation
 * échappait au plafond : un second chemin d'énumération numéro → existence.
 *
 * Même magasin (`rl:tx-core-recipient-verify:`, Redis partagé, mémoire sans
 * Redis — annoncé), même clé (`u:<compte>`) : la route et l'initiation
 * décomptent le même quota. Le magasin est initialisé par la création du
 * limiteur (express-rate-limit), avant tout décompte direct.
 */

const { createRecipientVerifyLimiter, recipientVerifyKey, RECIPIENT_VERIFY_LIMIT } = require("../../middleware/recipientVerifyLimiter");
const { createSharedLimiterStore } = require("../sharedLimiterStore");

let state = null;

function getState() {
  if (!state) {
    const { store } = createSharedLimiterStore({ prefix: "rl:tx-core-recipient-verify:" });
    // La création du limiteur initialise le magasin (fenêtre d'une heure).
    const limiter = createRecipientVerifyLimiter({ store });
    state = { store, limiter };
  }
  return state;
}

/** Le limiteur de la route, sur le magasin partagé. */
function recipientVerifyLimiter(req, res, next) {
  return getState().limiter(req, res, next);
}

/**
 * Décompte UNE consultation pour ce compte, hors route (initiation).
 * `{ allowed, totalHits }` — `allowed: false` au-delà du plafond.
 */
async function consumeRecipientVerifyQuota(userId, { store = null, max = RECIPIENT_VERIFY_LIMIT.max } = {}) {
  const id = String(userId || "").trim();
  if (!id) throw new Error("consumeRecipientVerifyQuota : compte requis");

  const target = store || getState().store;
  const key = recipientVerifyKey({ user: { _id: id } });
  const result = await target.increment(key);
  const totalHits = Number(result?.totalHits);

  if (!Number.isFinite(totalHits)) {
    throw new Error("consumeRecipientVerifyQuota : compteur illisible");
  }

  return { allowed: totalHits <= max, totalHits };
}

module.exports = { recipientVerifyLimiter, consumeRecipientVerifyQuota };
