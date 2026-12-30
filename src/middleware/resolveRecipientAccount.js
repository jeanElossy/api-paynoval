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
 * Une app plus ancienne envoie encore l'e-mail : rien ne change pour elle. Si les
 * deux sont là et se contredisent, `initiateInternal.js` refuse.
 *
 * APRÈS `requireTransactionSignature` : la signature porte sur le corps REÇU.
 */

const createError = require("http-errors");

const OBJECT_ID = /^[a-f\d]{24}$/i;
const text = (v) => (typeof v === "string" ? v.trim() : "");
const low = (v) => text(v).toLowerCase();

/** Identifiant du compte à qui l'argent va, quand la demande ne donne que lui. Sinon `null`. */
function recipientAccountId(body) {
  if (low(body?.funds) !== "paynoval" || low(body?.destination) !== "paynoval") return null;
  if (text(body.toEmail)) return null;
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
      req.body.toEmail = email;
      return next();
    } catch (err) {
      return next(err);
    }
  };

/** Deux désignations du destinataire doivent nommer le MÊME compte : on ne choisit pas à la place du client. */
function assertSameRecipient(recipientInfo, receiver) {
  const id = text(recipientInfo?.receiverId);
  if (id && id.toLowerCase() !== String(receiver?._id || "").toLowerCase()) {
    throw createError(400, "La demande contient deux valeurs différentes pour la même information.", {
      code: "CONTRADICTORY_FIELDS",
      details: { fact: "recipient" },
    });
  }
}

module.exports = { resolveRecipientAccount, recipientAccountId, assertSameRecipient };
