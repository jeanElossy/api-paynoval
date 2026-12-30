"use strict";

/**
 * Ce que le moteur sait d'un client pour son niveau de risque : des COMPTES,
 * jamais un montant, un nom ou un motif détaillé.
 */
const MAX_USERS = 200;
const WINDOW_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

const EMPTY = Object.freeze({ sanctionsHits: 0, blacklistHits: 0, reviewsOpened: 0, reviewsRejected: 0 });

function kindOf(code) {
  if (code === "PEP_SANCTIONED" || code === "SANCTIONS_SCREENING_BLOCKED") return "sanctionsHits";
  if (String(code).startsWith("BLACKLISTED")) return "blacklistHits";
  return null;
}

/** Un compte par client demandé, à zéro compris. Une lecture en échec lève : « rien trouvé » se prouve. */
async function readClientRiskSignals({ userIds, AMLLog, ReviewCase, codeOf, toObjectId, now = new Date() }) {
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
  const signals = new Map(userIds.map((id) => [String(id), { ...EMPTY }]));

  const flagged = AMLLog.find({
    userId: { $in: userIds.map(toObjectId) },
    mode: { $ne: "sandbox" },
    flagged: true,
    createdAt: { $gte: since },
  })
    .select("userId flagReason details.complianceCode details.code details.sanctionsScreening.reason details.blacklistHit.code")
    .lean()
    .cursor();

  for await (const entry of flagged) {
    const kind = kindOf(codeOf(entry));
    if (kind) signals.get(String(entry.userId))[kind] += 1;
  }

  const reviews = await ReviewCase.aggregate([
    { $match: { userId: { $in: userIds.map(String) }, mode: { $ne: "sandbox" }, openedAt: { $gte: since } } },
    { $group: { _id: { userId: "$userId", status: "$status" }, n: { $sum: 1 } } },
  ]);
  for (const { _id, n } of reviews) {
    const row = signals.get(String(_id.userId));
    row.reviewsOpened += n;
    if (_id.status === "rejected") row.reviewsRejected += n;
  }

  return Object.fromEntries(signals);
}

module.exports = { MAX_USERS, WINDOW_DAYS, readClientRiskSignals };
