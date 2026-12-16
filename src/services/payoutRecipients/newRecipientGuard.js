"use strict";

/**
 * ============================================================================
 * GARDE-FOU « NOUVEAU NUMÉRO » — PREMIER ENVOI VERS UN TIERS (2026-12-15)
 * ============================================================================
 *
 * Décision de l'utilisateur du 2026-12-15 (pratique de Revolut et de Wise) :
 * le PREMIER envoi vers un numéro mobile money que ce compte n'a jamais payé
 * avec succès est
 *   1. PLAFONNÉ : 100 000 F CFA (XOF, XAF) ou 200 $ CA, sur le montant débité ;
 *   2. CONFIRMÉ : l'expéditeur doit avoir vu l'avertissement « premier envoi
 *      vers ce numéro » et le valider (`newRecipientAcknowledged: true`).
 * Les envois suivants vers ce même numéro reprennent les plafonds normaux.
 *
 * Pourquoi : le nom du titulaire n'est pas vérifiable chez l'opérateur (le
 * prestataire ne l'offre pas). Un numéro mal saisi, ou un compte piraté qui
 * vide le solde vers un numéro inconnu, perd au plus ce plafond.
 *
 * « Déjà payé » = une réclamation de CE compte, pour CE numéro (format
 * international), dont la transaction est `confirmed`. Un envoi échoué,
 * annulé ou en cours ne compte pas.
 *
 * Contrôlé APRÈS le prix et AVANT la réservation : un refus ne bloque rien.
 * Devise sans plafond décidé ⇒ refus (règle B.2), jamais « pas de plafond ».
 *
 * Codes : `403 NEW_RECIPIENT_LIMIT` (plafond ; la réponse porte `limit` et `currency`),
 * `428 NEW_RECIPIENT_CONFIRMATION_REQUIRED` (confirmation attendue — 428 et
 * non 409, que l'app lit comme une issue incertaine), `422
 * NEW_RECIPIENT_CURRENCY_UNSUPPORTED`.
 */

const createError = require("http-errors");

/** Plafonds du premier envoi, par devise débitée — décision du 2026-12-15. */
const FIRST_TRANSFER_CAPS = Object.freeze({
  XOF: 100000,
  XAF: 100000,
  CAD: 200,
});

function upper(value) {
  return String(value ?? "").trim().toUpperCase();
}

/**
 * Décision PURE.
 * @returns {{ firstTransfer: boolean, limit?: number, currency?: string }}
 */
function assessFirstTransfer({ isFirstTransfer, amount, currency, acknowledged }) {
  if (!isFirstTransfer) return { firstTransfer: false };

  const cur = upper(currency);
  const limit = FIRST_TRANSFER_CAPS[cur];

  if (limit === undefined) {
    throw createError(422, "Premier envoi vers ce numéro indisponible dans cette devise.", {
      code: "NEW_RECIPIENT_CURRENCY_UNSUPPORTED",
    });
  }

  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) {
    throw createError(422, "Montant illisible : premier envoi refusé.", { code: "NEW_RECIPIENT_AMOUNT_INVALID" });
  }

  if (value > limit) {
    throw createError(
      403,
      `Premier envoi vers ce numéro : ${limit.toLocaleString("fr-FR")} ${cur} au maximum. ` +
        "Les envois suivants vers ce numéro reprendront vos plafonds habituels.",
      { code: "NEW_RECIPIENT_LIMIT", limit, limitCurrency: cur }
    );
  }

  if (acknowledged !== true) {
    throw createError(
      428,
      "Premier envoi vers ce numéro : vérifiez le numéro et le nom du bénéficiaire, puis confirmez.",
      { code: "NEW_RECIPIENT_CONFIRMATION_REQUIRED", limit, limitCurrency: cur }
    );
  }

  return { firstTransfer: true, limit, currency: cur };
}

function defaultDeps() {
  return {
    async findClaimTransactionIds({ senderId, mode, phoneE164 }) {
      const { getTxConn } = require("../../config/db");
      const TransferClaim = require("../../models/TransferClaim")(getTxConn());
      const claims = await TransferClaim.find({ sender: senderId, mode, recipientPhoneE164: phoneE164 })
        .select("transaction")
        .lean();
      return claims.map((c) => c.transaction);
    },
    async anyConfirmed(transactionIds) {
      if (!transactionIds.length) return false;
      const runtime = require("../transactions/shared/runtime");
      const { Transaction } = runtime.lazyModels(["Transaction"]);
      return Boolean(await Transaction.exists({ _id: { $in: transactionIds }, status: "confirmed" }));
    },
  };
}

/** Ce compte a-t-il déjà payé ce numéro avec succès, dans ce monde (live / simulation) ? */
async function isFirstTransferToRecipient({ senderId, mode, phoneE164 }, deps = defaultDeps()) {
  if (!senderId || !phoneE164 || !mode) {
    // Donnée d'identification absente : on ne présume pas un destinataire connu.
    return true;
  }
  const ids = await deps.findClaimTransactionIds({ senderId, mode, phoneE164 });
  return !(await deps.anyConfirmed(ids));
}

/**
 * Interac (2026-12-16) : aucun lien de réclamation PayNoval, donc aucune
 * `TransferClaim` — « déjà payé » = un virement Interac CONFIRMÉ de ce compte,
 * dans ce monde, vers la même adresse e-mail ou le même numéro.
 */
async function isFirstInteracTransferToRecipient({ senderId, mode, contact }, deps = null) {
  const email = String(contact?.email || "").trim().toLowerCase();
  const phone = String(contact?.phone || "").trim();
  if (!senderId || !mode || (!email && !phone)) return true;
  const find =
    deps?.exists ||
    (async (query) => {
      const runtime = require("../transactions/shared/runtime");
      const { Transaction } = runtime.lazyModels(["Transaction"]);
      return Boolean(await Transaction.exists(query));
    });
  const or = [];
  if (email) or.push({ "metadata.interacContact.email": email });
  if (phone) or.push({ "metadata.interacContact.phone": phone });
  return !(await find({
    sender: senderId,
    mode,
    flow: "PAYNOVAL_TO_INTERAC_PAYOUT",
    operationType: "TRANSFER",
    status: "confirmed",
    $or: or,
  }));
}

module.exports = {
  isFirstInteracTransferToRecipient,
  FIRST_TRANSFER_CAPS,
  assessFirstTransfer,
  isFirstTransferToRecipient,
};
