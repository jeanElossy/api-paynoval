"use strict";

/**
 * E-mail masqué : deux lettres, des étoiles, le domaine (`aw*******@example.com`).
 *
 * ⚠️ MÊME FORME que `paynoval-backend/services/paynovalRecipientLookup.service.js#maskEmail` :
 * la recherche d'un destinataire rend cette adresse, le téléphone la renvoie et
 * `middleware/resolveRecipientAccount.js` la compare. Les deux dépôts testent les mêmes exemples.
 */
function maskEmail(email = "") {
  const [name, domain] = String(email || "").trim().toLowerCase().split("@");
  if (!name || !domain) return "";
  return `${name.slice(0, 2)}${"*".repeat(Math.max(2, name.length - 2))}@${domain}`;
}

module.exports = { maskEmail };
