"use strict";

/**
 * TRANSFERTS PAR LIEN, VUS PAR L'ÉQUIPE (2026-12-30), lecture seule.
 *
 * Le support doit savoir si le SMS est parti, si le lien est bloqué, et ce que
 * le client peut faire. Jamais rendus : le jeton, le code, la réponse ni la
 * question. Le numéro mobile money est entier, celui d'une carte réduit à
 * quatre chiffres.
 */

const { CLAIM_STATUSES, LINK_SMS_GRACE_MS, MAX_FAILED_ATTEMPTS, MAX_LINK_RESENDS, claimBlocker, claimLinkView, linkResendBlocker } = require("./claimRules");

const LIVE = { mode: { $ne: "sandbox" } };
const MAX_LIMIT = 50;
const MOBILE_MONEY_FLOW = "PAYNOVAL_TO_MOBILEMONEY_PAYOUT";

const notSent = (now) => ({
  $or: [{ linkSmsFailedAt: { $ne: null } }, { linkSmsSentAt: null, createdAt: { $lte: new Date(now - LINK_SMS_GRACE_MS) } }],
});

/** Filtres de la liste. Table close : aucune valeur du navigateur n'entre dans la requête. */
const FILTERS = Object.freeze({
  not_sent: (now) => ({ status: CLAIM_STATUSES.OPEN, expiresAt: { $gt: new Date(now) }, ...notSent(now) }),
  waiting: (now) => ({ status: CLAIM_STATUSES.OPEN, expiresAt: { $gt: new Date(now) }, linkSmsSentAt: { $ne: null }, linkSmsFailedAt: null }),
  locked: () => ({ status: CLAIM_STATUSES.LOCKED }),
  claimed: () => ({ status: CLAIM_STATUSES.CLAIMED }),
  refused: () => ({ status: CLAIM_STATUSES.REFUSED }),
  expired: (now) => ({ status: CLAIM_STATUSES.OPEN, expiresAt: { $lte: new Date(now) } }),
});

/** L'état affiché. Une transaction qui n'est plus en attente ferme le lien. */
function staffStateOf({ claim, txStatus, now }) {
  const blocker = claimBlocker({ claim, txStatus, now });
  if (blocker === "CLAIM_ALREADY_USED") return "claimed";
  if (blocker === "CLAIM_REFUSED") return "refused";
  if (blocker === "CLAIM_LOCKED") return "locked";
  if (blocker === "CLAIM_CLOSED") return "closed";
  if (blocker === "CLAIM_UNDER_REVIEW") return "under_review";
  if (blocker === "CLAIM_EXPIRED") return "expired";
  if (claim.proofsVerifiedAt) return "identity";

  const sent = claimLinkView({ claim, now })?.sent;
  if (sent === null) return "sending";
  return sent ? "waiting" : "not_sent";
}

const readAmount = (value) => {
  const n = value === null || value === undefined ? NaN : Number(String(value));
  return Number.isFinite(n) ? n : null;
};

/** Pure. `canResend` : le serveur accepterait un renvoi maintenant. */
function staffView({ claim, tx, now = Date.now() }) {
  const blocker = claimBlocker({ claim, txStatus: tx?.status, now }) || linkResendBlocker({ claim, now, by: "staff" });
  const fullPhone = tx?.flow === MOBILE_MONEY_FLOW ? claim.recipientPhoneE164 : null;

  return {
    transactionId: String(claim.transaction),
    reference: tx?.reference || null,
    senderId: String(claim.sender),
    senderName: tx?.senderName || null,
    amount: readAmount(tx?.amountTarget),
    currency: tx?.currencyTarget || tx?.localCurrencySymbol || null,
    phone: fullPhone || (claim.recipientPhoneLast4 ? `•••• ${claim.recipientPhoneLast4}` : null),
    state: staffStateOf({ claim, txStatus: tx?.status, now }),
    createdAt: claim.createdAt,
    expiresAt: claim.expiresAt,
    smsSentAt: claim.linkSmsSentAt || null,
    smsFailedAt: claim.linkSmsFailedAt || null,
    claimedAt: claim.claimedAt || null,
    failedAttempts: Number(claim.failedAttempts || 0),
    maxAttempts: MAX_FAILED_ATTEMPTS,
    resends: {
      sender: Number(claim.linkResendCount || 0),
      staff: Number(claim.staffResendCount || 0),
      max: MAX_LINK_RESENDS,
      lastAt: claim.linkLastResentAt || null,
    },
    canResend: blocker === null,
    resendBlocker: blocker,
  };
}

const FIELDS =
  "transaction sender status mode createdAt expiresAt linkSmsSentAt linkSmsFailedAt claimedAt failedAttempts " +
  "linkResendCount linkLastResentAt staffResendCount proofsVerifiedAt recipientPhoneLast4 +recipientPhoneE164";
const TX_FIELDS = "reference flow status senderName amountTarget currencyTarget localCurrencySymbol";

const intOf = (raw, fallback, max) => {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
};

const pickState = (raw) => (typeof raw === "string" && Object.hasOwn(FILTERS, raw) ? raw : null);
const pickReference = (raw) => (typeof raw === "string" && /^[\w-]{4,64}$/.test(raw.trim()) ? raw.trim() : null);

async function listClaimsForStaff({ query = {}, Claim, Transaction, now = Date.now() }) {
  const page = intOf(query.page, 1, 1000);
  const limit = intOf(query.limit, 25, MAX_LIMIT);
  const state = pickState(query.state);
  const filter = { ...LIVE, ...(state ? FILTERS[state](now) : {}) };

  if (query.q) {
    const reference = pickReference(query.q);
    const found = reference ? await Transaction.find({ reference }).select("_id").limit(5).lean() : [];
    filter.transaction = { $in: found.map((tx) => tx._id) };
  }

  const [rows, total, notSentCount, lockedCount] = await Promise.all([
    Claim.find(filter).select(FIELDS).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Claim.countDocuments(filter),
    Claim.countDocuments({ ...LIVE, ...FILTERS.not_sent(now) }),
    Claim.countDocuments({ ...LIVE, ...FILTERS.locked(now) }),
  ]);

  const txs = await Transaction.find({ _id: { $in: rows.map((row) => row.transaction) } }).select(TX_FIELDS).lean();
  const byId = new Map(txs.map((tx) => [String(tx._id), tx]));

  return {
    data: rows.map((claim) => staffView({ claim, tx: byId.get(String(claim.transaction)), now })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    counts: { not_sent: notSentCount, locked: lockedCount },
  };
}

module.exports = { FILTERS, listClaimsForStaff, staffStateOf, staffView };
