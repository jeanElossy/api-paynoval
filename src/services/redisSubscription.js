"use strict";

/**
 * ABONNEMENT REDIS QUI SURVIT À UN DÉMARRAGE SANS REDIS (2026-12-30).
 *
 * `SUBSCRIBE` échoue après deux tentatives quand Redis est injoignable, et ioredis ne
 * refait, à la reconnexion, que les abonnements qui avaient RÉUSSI. Un service démarré
 * pendant une panne de Redis restait donc sans invalidation jusqu'à son redémarrage :
 * liste noire et prix changés ailleurs n'arrivaient plus qu'à l'expiration du cache.
 *
 * On réessaie à chaque connexion tant que le serveur n'a pas confirmé une fois.
 *
 * @param {object} subscriber client DÉDIÉ
 * @param {string} channel
 * @param {object} hooks
 * @param {(err: Error) => void} hooks.onFailure
 * @param {() => void} [hooks.onLate] abonné après coup : des messages ont pu être manqués
 * @returns {Promise<boolean>} issue de la PREMIÈRE tentative ; ne rejette jamais
 */
function keepSubscribed(subscriber, channel, { onFailure, onLate }) {
  let confirmed = false;
  let running = null;

  const attempt = ({ late = false } = {}) => {
    running ||= (async () => {
      try {
        await subscriber.subscribe(channel);
        confirmed = true;
        if (late) onLate?.();
      } catch (err) {
        onFailure(err);
      } finally {
        running = null;
      }
      return confirmed;
    })();
    return running;
  };

  const first = attempt();
  subscriber.on("ready", async () => {
    await first;
    if (!confirmed) await attempt({ late: true });
  });
  return first;
}

module.exports = { keepSubscribed };
