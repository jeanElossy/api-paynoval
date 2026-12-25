"use strict";

/**
 * QUI APPELLE UNE ROUTE INTERNE ? (test d'intrusion, 2026-12-25)
 *
 * `internalProtect` prouve que la requête vient d'un de nos services, pas que
 * la personne derrière en a le droit. La passerelle contrôle le rôle, mais une
 * route oubliée chez elle aurait suffi à ouvrir les barèmes à un client. Chaque
 * service revérifie donc lui-même (« zero trust », modèle
 * BeyondProd de Google) :
 *   · `staffOnly(roles)` : relayé pour un membre de l'équipe, relu en base ;
 *   · `serviceOnly` : appel de service à service, jamais au nom de quelqu'un.
 */

const { internalProtect } = require("./authMiddleware");
const requireRole = require("./requireRole");

const CONFIG_STAFF = Object.freeze(["admin", "superadmin"]);

/** La passerelle lit le rôle dans le jeton : un agent désactivé depuis y passe encore. */
function refuseBlockedStaff(req, res, next) {
  if (req.user?.accountBlocked !== true) return next();
  return res.status(403).json({ success: false, code: "STAFF_ACCOUNT_BLOCKED", error: "Compte désactivé." });
}

/** Rôle, compte actif et double authentification de l'équipe (`requireRole`). */
function staffOnly(roles = CONFIG_STAFF) {
  return [internalProtect, refuseBlockedStaff, requireRole([...roles])];
}

/** Une session de personne (JWT : trois parties) jointe à l'appel. */
const USER_SESSION = /^Bearer\s+[\w-]+\.[\w-]+\.[\w-]+$/i;

function refuseOnBehalfOfUser(req, res, next) {
  const relayed = Boolean(req.user?._id) || USER_SESSION.test(String(req.headers.authorization || "").trim());
  if (!relayed) return next();
  return res.status(403).json({ success: false, code: "SERVICE_ONLY", error: "Route réservée aux services." });
}

const serviceOnly = Object.freeze([internalProtect, refuseOnBehalfOfUser]);

module.exports = { CONFIG_STAFF, staffOnly, serviceOnly, refuseBlockedStaff, refuseOnBehalfOfUser };
