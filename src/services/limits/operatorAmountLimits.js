"use strict";

/**
 * ============================================================================
 * MONTANT MINIMUM ET MAXIMUM DE L'OPÉRATEUR — AVANT DE DÉBITER (2026-12-25)
 * ============================================================================
 *
 * Demande de l'utilisateur : prévenir le client AVANT l'envoi, au lieu de le
 * laisser confirmer un montant que l'opérateur refusera (pratique de Wise et de
 * Taptap Send : le montant minimum et maximum du destinataire sous la saisie).
 *
 *   dépôt               → ce que le client PAIE chez son opérateur ;
 *   retrait, transfert  → ce que l'opérateur VERSE (montant reçu).
 *
 * INCONNU ⇒ l'opération continue. Ce n'est pas un repli sur le chemin de
 * l'argent : aucune valeur n'est supposée, et l'opérateur contrôle toujours
 * l'ordre lui-même — un refus rend l'argent (`submitExternalExecution`).
 *
 * Ce module ne connaît aucun prestataire : il passe par `providerSelector`.
 */

const createError = require("http-errors");

const OPERATOR_LIMIT_CODES = Object.freeze({
  BELOW_MIN: "LIMIT_OPERATOR_MIN",
  ABOVE_MAX: "LIMIT_OPERATOR_MAX",
});

const DIRECTION_OF = Object.freeze({ DEPOSIT: "collection", WITHDRAW: "payout", TRANSFER: "payout" });

function defaultDeps() {
  return {
    lookup: require("../../providers/providerSelector").amountLimits,
    logger: require("../../logger"),
  };
}

/** `{ currency, min, max }`, ou `null` si l'opérateur ne les donne pas. Ne lève jamais. */
async function readOperatorLimits({ operation, operator, provider = operator, mode, country, currency }, deps = defaultDeps()) {
  const direction = DIRECTION_OF[operation];
  if (!direction || !operator || !country || !/^[A-Z]{3}$/.test(String(currency || ""))) return null;

  try {
    const limits = await deps.lookup({
      rail: "mobilemoney",
      provider,
      mode,
      operator,
      country,
      currency,
      direction,
    });
    return limits ? { currency, min: limits.min, max: limits.max } : null;
  } catch (err) {
    deps.logger?.warn?.(
      "[limits] montants de l'opérateur illisibles — CONSÉQUENCE : non vérifiés avant l'envoi, l'opérateur tranche",
      { operation, operator, country, currency, code: err?.code || err?.name || null }
    );
    return null;
  }
}

/** Le refus à opposer à ce montant, ou `null`. Pur. */
function operatorAmountRefusal({ limits, amount }) {
  const value = Number(amount);
  if (!limits || !Number.isFinite(value)) return null;

  const { currency, min, max } = limits;
  const details = { currencyCode: currency, min, max };

  if (min !== null && value < min) {
    return {
      code: OPERATOR_LIMIT_CODES.BELOW_MIN,
      message: `Montant trop petit pour cet opérateur : minimum ${min} ${currency}.`,
      details,
    };
  }
  if (max !== null && value > max) {
    return {
      code: OPERATOR_LIMIT_CODES.ABOVE_MAX,
      message: `Montant trop élevé pour cet opérateur : maximum ${max} ${currency}.`,
      details,
    };
  }
  return null;
}

/** Lève un refus 422 AVANT toute réserve et tout ordre si l'opérateur n'accepte pas ce montant. */
async function assertOperatorAmount({ amount, ...query }, deps) {
  const refusal = operatorAmountRefusal({ limits: await readOperatorLimits(query, deps), amount });
  if (refusal) throw createError(422, refusal.message, { code: refusal.code, details: refusal.details });
}

module.exports = { OPERATOR_LIMIT_CODES, readOperatorLimits, operatorAmountRefusal, assertOperatorAmount };
