"use strict";

const { RELEASED_STATUSES } = require("../limits/limitUsage");

/**
 * Ce compte a-t-il déjà envoyé de l'argent à ce compte PayNoval ? Un envoi
 * échoué, annulé ou remboursé ne compte pas. Identité absente ⇒ inconnu.
 */
async function hasPaidReceiver({ Transaction, senderId, receiverId }) {
  if (!senderId || !receiverId) return false;
  return Boolean(
    await Transaction.exists({
      sender: senderId,
      receiver: receiverId,
      flow: "PAYNOVAL_INTERNAL_TRANSFER",
      status: { $nin: RELEASED_STATUSES },
    })
  );
}

module.exports = { hasPaidReceiver };
