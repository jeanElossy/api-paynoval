"use strict";

/**
 * ============================================================================
 * DESTINATAIRE DÉSIGNÉ PAR SON COMPTE, PAS PAR SON E-MAIL (2026-12-29)
 * ============================================================================
 *
 * Pour lancer un transfert PayNoval → PayNoval, l'app devait envoyer l'e-mail du
 * destinataire. Le serveur le lui donnait donc en entier dès qu'elle cherchait un
 * numéro : l'écran le masquait, la réponse non.
 *
 * L'app envoie désormais `recipientInfo.receiverId`, l'identifiant rendu par la
 * recherche (il est déjà couvert par la signature du téléphone, `SCA_FIELDS`).
 * L'e-mail est lu ICI, avant tout contrôle : listes noires, sanctions, plafonds et
 * journal d'audit continuent de recevoir la même valeur qu'avant, et elle ne
 * repart jamais vers le téléphone.
 *
 * Une app plus ancienne exige un e-mail pour avancer. Trouvé par son numéro, le
 * destinataire lui est rendu avec son adresse MASQUÉE (`aw*******@example.com`,
 * 2026-12-30) : elle la renvoie ici avec `receiverId`, on vérifie qu'elle est bien
 * celle de ce compte, puis la vraie la remplace partout. Une adresse masquée sans
 * identifiant ne désigne personne : le moteur répond « introuvable ».
 *
 * Un e-mail complet (saisi par le client) reste lu tel quel. S'il contredit
 * l'identifiant, `initiateInternal.js` refuse.
 *
 * APRÈS `requireTransactionSignature` : la signature porte sur le corps REÇU.
 */

const createError = require("http-errors");
const { maskEmail } = require("../utils/maskEmail");
const { setRecipientEmail } = require("../services/transactions/shared/initiationFacts");

const OBJECT_ID = /^[a-f\d]{24}$/i;
const text = (v) => (typeof v === "string" ? v.trim() : "");
const low = (v) => text(v).toLowerCase();

const isMasked = (email) => email.includes("*");

function contradiction() {
  return createError(400, "La demande contient deux valeurs différentes pour la même information.", {
    code: "CONTRADICTORY_FIELDS",
    details: { fact: "recipient" },
  });
}

/** Identifiant du compte à qui l'argent va, quand aucun e-mail complet ne le dit. Sinon `null`. */
function recipientAccountId(body) {
  if (low(body?.funds) !== "paynoval" || low(body?.destination) !== "paynoval") return null;
  const given = low(body.toEmail);
  if (given && !isMasked(given)) return null;
  const id = text(body.recipientInfo?.receiverId);
  return OBJECT_ID.test(id) ? id : null;
}

const defaultFindEmail = async (id) => {
  const { getUsersConn } = require("../config/db");
  const User = require("../models/User")(getUsersConn());
  const user = await User.findOne({ _id: id, isDeleted: { $ne: true } }).select("email").lean();
  return user?.email || null;
};

/** Une lecture impossible remonte : rien ne part (règle B.2). */
const resolveRecipientAccount =
  ({ findEmail = defaultFindEmail } = {}) =>
  async (req, _res, next) => {
    try {
      const id = recipientAccountId(req.body);
      if (!id) return next();
      const email = low(await findEmail(id));
      // Même réponse que pour un compte d'un autre mode : ne pas révéler qu'il existe.
      if (!email) throw createError(404, "Destinataire introuvable");
      const given = low(req.body.toEmail);
      if (given && given !== email && given !== maskEmail(email)) throw contradiction();
      setRecipientEmail(req.body, email);
      return next();
    } catch (err) {
      return next(err);
    }
  };

/** Deux désignations du destinataire doivent nommer le MÊME compte : on ne choisit pas à la place du client. */
function assertSameRecipient(recipientInfo, receiver) {
  const id = text(recipientInfo?.receiverId);
  if (id && id.toLowerCase() !== String(receiver?._id || "").toLowerCase()) {
    throw contradiction();
  }
}

module.exports = { resolveRecipientAccount, recipientAccountId, assertSameRecipient };
