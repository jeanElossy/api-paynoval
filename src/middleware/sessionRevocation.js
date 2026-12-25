"use strict";

const mongoose = require("mongoose");

const { issuedBefore } = require("../utils/tokenIssue");

const STAFF_ROLES = new Set([
  "support",
  "admin",
  "superadmin",
  "compliance",
  "security",
  "fraud-analyst",
  "finance",
  "readonly",
]);

const isStaffRole = (role) => STAFF_ROLES.has(String(role || "").trim().toLowerCase());

/**
 * Returns the refusal for a revoked token, or null. Staff tokens must point to
 * a live session of `staffsessions` (owned by the backend, same users
 * database). Fails closed when the session cannot be read.
 */
async function readSessionRefusal({ user, decoded, database, now = Date.now() }) {
  if (issuedBefore(decoded, user?.tokensInvalidBefore)) {
    return { status: 401, message: "Session révoquée" };
  }
  if (!isStaffRole(user?.role)) return null;

  if (!decoded?.sid || !mongoose.isValidObjectId(decoded.sid)) {
    return { status: 401, message: "Session du personnel requise" };
  }

  let session;
  try {
    session = await database.collection("staffsessions").findOne(
      { _id: new mongoose.Types.ObjectId(String(decoded.sid)), user: user._id },
      { projection: { revokedAt: 1, absoluteExpiresAt: 1, lockedAt: 1 } }
    );
  } catch (_err) {
    return { status: 503, message: "Vérification de session indisponible" };
  }

  if (!session || session.revokedAt || new Date(session.absoluteExpiresAt).getTime() <= now) {
    return { status: 401, message: "Session du personnel expirée" };
  }
  // Console verrouillée pour inactivité : rouverte par le backend, avec un code.
  if (session.lockedAt) return { status: 401, message: "Session du personnel verrouillée" };
  return null;
}

module.exports = { isStaffRole, readSessionRefusal };
