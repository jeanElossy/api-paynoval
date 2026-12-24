"use strict";

/**
 * LE SEUL POINT OÙ UN ORDRE SORT VERS UN PRESTATAIRE (2026-12-24).
 *
 * Une erreur levée AVANT cet appel (prestataire inconnu, montant illisible) veut
 * dire que rien n'est parti : on peut rendre l'argent. Une erreur levée PENDANT
 * l'appel ne dit pas si l'ordre est arrivé : `afterSend` le signale, et l'argent
 * reste réservé jusqu'à une relecture. Confondre les deux ferait rembourser un
 * versement déjà payé.
 */
async function sendToProvider(adapter, operation, payload) {
  try {
    return await adapter[operation](payload);
  } catch (err) {
    // Rail non configuré : l'adaptateur refuse avant tout appel réseau.
    if (err && typeof err === "object" && err.name !== "ProviderConfigError") err.afterSend = true;
    throw err;
  }
}

module.exports = { sendToProvider };
