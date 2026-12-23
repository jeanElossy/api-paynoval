"use strict";

/**
 * ============================================================================
 * PLAFOND D'UN NOUVEAU TÉLÉPHONE — règles pures (2026-12-23)
 * ============================================================================
 *
 * Pendant 24 heures après une connexion depuis un téléphone inconnu, le TOTAL
 * qui sort du compte est plafonné, tous rails et toutes opérations confondus :
 * qui a franchi le mot de passe et le code SMS ne peut pas vider le compte, et
 * le titulaire, prévenu par une alerte, a le temps de réagir. Choix de
 * l'utilisateur du 2026-12-23. Revolut impose 12 heures d'attente à Singapour :
 *   https://help.revolut.com/en-SG/help/more/what-is-the-12-hour-cooling-off-period-for-new-devices/
 *
 * Les dates viennent de `User.newPhoneSince` / `newPhoneUntil`, écrites par
 * `paynoval-backend` AVANT d'ouvrir la session (`services/auth/signInCheck.js`) :
 * rien de ce que le téléphone envoie ne peut les retirer. Elles valent pour le
 * COMPTE. Se reconnecter pendant la période en repousse la FIN, jamais le début
 * du cumul : le plafond ne se recharge pas en se reconnectant.
 *
 * Le montant suit la politique active (approuvée à quatre yeux) : une part du
 * plus petit plafond 24 h de sortie dans la devise. Les dépôts restent libres.
 */

const { RAILS_BY_OPERATION } = require("./limitCatalog");
const { LIMIT_CODES, LimitError } = require("./limitPolicy");
const { isCounted, operationsOfTransaction, sourceAmountOf, sourceCurrencyOf } = require("./limitUsage");

/** Valeur de départ, à confirmer par la conformité. */
const NEW_PHONE_SHARE = 0.1;
const OUTGOING_OPERATIONS = Object.freeze(["WITHDRAW", "TRANSFER"]);

const isOutgoing = (operation) => OUTGOING_OPERATIONS.includes(operation);

const timeOf = (value) => (value instanceof Date || typeof value === "string" ? new Date(value).getTime() : NaN);

/**
 * La période en cours, ou `null`. Une seule date, ou une date illisible, lève :
 * l'appelant refuse l'opération (règle B.2).
 */
function readNewPhone(account, now) {
  const { newPhoneSince = null, newPhoneUntil = null } = account || {};
  if (newPhoneSince === null && newPhoneUntil === null) return null;
  const since = timeOf(newPhoneSince);
  const until = timeOf(newPhoneUntil);
  if (!(since < until)) {
    throw Object.assign(new Error("Période du nouveau téléphone illisible."), { code: "LIMIT_ACCOUNT_UNREADABLE" });
  }
  return until > now ? { since: new Date(since), until: new Date(until) } : null;
}

/** Le plafond total de sortie dans cette devise, sur la politique ACTIVE. */
function newPhoneCap(limits, currency) {
  const daily = OUTGOING_OPERATIONS.flatMap((operation) =>
    RAILS_BY_OPERATION[operation].map((rail) => limits?.[operation]?.[rail]?.[currency]?.rolling24h)
  ).filter((value) => Number.isFinite(value) && value > 0);
  if (!daily.length) {
    throw new LimitError(LIMIT_CODES.UNDEFINED, "Aucun plafond défini pour cette devise.", { currency });
  }
  return Math.floor(Math.min(...daily) * NEW_PHONE_SHARE);
}

/**
 * Ce qui est sorti depuis la connexion. Une opération au sens inconnu compte :
 * bloquer un peu tôt vaut mieux que laisser passer.
 */
function outgoingSince(rows, { currency, since }) {
  const from = since.getTime();
  let total = 0;
  for (const tx of rows || []) {
    if (!isCounted(tx.status) || sourceCurrencyOf(tx) !== currency) continue;
    if (operationsOfTransaction(tx).includes("DEPOSIT")) continue;
    const at = new Date(tx.createdAt).getTime();
    if (Number.isFinite(at) && at < from) continue;
    total += sourceAmountOf(tx);
  }
  return Math.round(total * 100) / 100;
}

/** Ce que voient le client et le refus : plafond, utilisé, reste, fin. */
function describeNewPhone(period, { limits, currency, rows }) {
  const limit = newPhoneCap(limits, currency);
  const used = outgoingSince(rows, { currency, since: period.since });
  return {
    currency,
    limit,
    used,
    remaining: Math.max(0, Math.round((limit - used) * 100) / 100),
    until: period.until.toISOString(),
  };
}

/** Le montant possible MAINTENANT, tous plafonds compris. */
const withNewPhone = (view, newPhone) =>
  newPhone && isOutgoing(view.operation)
    ? { ...view, availableNow: Math.min(view.availableNow, newPhone.remaining) }
    : view;

/**
 * Ajoute ce plafond au verdict des plafonds ordinaires. Quand c'est lui qui
 * bloque, c'est lui qui est annoncé ; `remaining` dit toujours le possible réel.
 */
function applyNewPhone(verdict, newPhone, amount) {
  if (!newPhone || !isOutgoing(verdict.view.operation)) return verdict;
  const view = withNewPhone(verdict.view, newPhone);
  if (!(Number(amount) <= newPhone.remaining)) {
    return {
      allowed: false,
      code: LIMIT_CODES.NEW_PHONE,
      limit: newPhone.limit,
      remaining: view.availableNow,
      releasesAt: newPhone.until,
      view,
    };
  }
  return { ...verdict, view };
}

module.exports = {
  NEW_PHONE_SHARE,
  isOutgoing,
  readNewPhone,
  newPhoneCap,
  outgoingSince,
  describeNewPhone,
  withNewPhone,
  applyNewPhone,
};
