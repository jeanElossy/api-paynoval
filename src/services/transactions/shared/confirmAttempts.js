"use strict";

/**
 * ESSAIS DE LA RÉPONSE DE SÉCURITÉ — comptés AVANT la vérification (2026-12-24).
 *
 * Deux défauts fermés :
 *   - l'essai était compté APRÈS la comparaison : cent requêtes parallèles
 *     lisaient toutes un compteur à zéro et obtenaient cent réponses. Un essai
 *     se RÉSERVE désormais par une mise à jour conditionnelle sur le compteur
 *     lu ; une seule requête parallèle l'obtient ;
 *   - une transaction bloquée le restait pour toujours : la fin du délai ne la
 *     rouvrait pas, alors que le message disait « réessayez après ». Le blocage
 *     est maintenant réellement temporaire, et le nombre TOTAL d'essais borné :
 *     au-delà, seul l'expéditeur peut annuler (ou l'échéance le fait).
 *
 * Pur : la décision se teste sans base.
 */

const { MAX_CONFIRM_ATTEMPTS, LOCK_MINUTES } = require("./helpers");

/** Deux séries de cinq essais, puis plus aucun. */
const MAX_TOTAL_ATTEMPTS = MAX_CONFIRM_ATTEMPTS * 2;

const BLOCKS = Object.freeze({ LOCKED: "locked", EXHAUSTED: "exhausted" });

function usedAttempts(tx) {
  const n = Number(tx?.attemptCount);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * @returns {{ blocked: string, lockedUntil: Date|null }
 *          |{ used: number, next: number, attemptsLeft: number, lockedUntil: Date|null }}
 */
function planAttempt(tx, now = new Date()) {
  const used = usedAttempts(tx);
  const lockedUntil = tx?.lockedUntil ? new Date(tx.lockedUntil) : null;

  if (used >= MAX_TOTAL_ATTEMPTS) return { blocked: BLOCKS.EXHAUSTED, lockedUntil: null };
  if (lockedUntil && lockedUntil > now) return { blocked: BLOCKS.LOCKED, lockedUntil };

  const next = used + 1;
  const closesSeries = next % MAX_CONFIRM_ATTEMPTS === 0;

  return {
    used,
    next,
    attemptsLeft: closesSeries ? 0 : MAX_CONFIRM_ATTEMPTS - (next % MAX_CONFIRM_ATTEMPTS),
    // Le dernier essai d'une série pose le délai AVANT la vérification : aucune
    // requête parallèle ne commence la série suivante pendant ce temps.
    lockedUntil: closesSeries ? new Date(now.getTime() + LOCK_MINUTES * 60 * 1000) : null,
  };
}

/** Mise à jour conditionnelle qui réserve l'essai : une seule requête la gagne. */
function reserveAttemptUpdate(tx, plan, now) {
  return {
    filter: {
      _id: tx._id,
      status: tx.status,
      attemptCount: plan.used === 0 ? { $in: [0, null] } : plan.used,
    },
    update: {
      $set: {
        attemptCount: plan.next,
        lastAttemptAt: now,
        lockedUntil: plan.lockedUntil,
        // Fin du délai : la transaction redevient confirmable.
        ...(tx.status === "locked" ? { status: "pending", providerStatus: "FUNDS_RESERVED" } : {}),
      },
    },
  };
}

module.exports = { BLOCKS, MAX_TOTAL_ATTEMPTS, planAttempt, reserveAttemptUpdate };
