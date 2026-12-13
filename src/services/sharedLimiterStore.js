"use strict";

/**
 * ============================================================================
 * MAGASIN PARTAGÉ D'UN LIMITEUR DÉDIÉ — SUR LE MAGASIN RÉSILIENT EXISTANT
 * ============================================================================
 *
 * Jusqu'ici, seul le limiteur GLOBAL de Tx-Core comptait dans Redis
 * (`server.js`, `rl:tx-core-global:`). Les limiteurs de route comptaient en
 * mémoire, donc par instance : à deux instances, un plafond de 20 en valait 40.
 *
 * Pour un plafond qui protège d'une ÉNUMÉRATION (consulter le nom associé à
 * des numéros, 2026-12-12), compter par instance revient à multiplier le
 * plafond par le nombre d'instances. Ce module donne à un limiteur dédié le
 * même magasin que le global :
 *
 *   - le client Redis DU PROCESSUS (`redisClientAccessor`, invariant A.8 :
 *     aucune connexion créée ici, ni par requête) ;
 *   - un préfixe PROPRE au limiteur (`rl:…`), sans quoi deux limiteurs
 *     partageraient un compteur ;
 *   - le repli mémoire de `resilientStore` : une panne Redis ne fait JAMAIS
 *     échouer la requête (express-rate-limit v6 n'a pas `passOnStoreError`),
 *     et l'on continue de compter, par instance, pendant la panne.
 *
 * Les clés `rl:` portent leur expiration (posée par `rate-limit-redis` à la
 * fenêtre du limiteur) : invariant A.6 tenu.
 *
 * Sans Redis : magasin mémoire, ANNONCÉ (règle B.6).
 *
 * Écrit en INJECTION : testable sans Redis.
 */

const { createResilientStore } = require("./resilientStore");
const { neutralizeScriptLoadRejections } = require("./redisStoreSafety");

function defaultLoadRedisStore() {
  try {
    return require("rate-limit-redis").RedisStore;
  } catch {
    return null;
  }
}

/**
 * @param {object}   p
 * @param {string}   p.prefix            préfixe Redis du limiteur, `rl:` en tête
 * @param {Function} [p.getClient]       client Redis du processus, ou `null`
 * @param {Function} [p.loadRedisStore]  classe `RedisStore`, ou `null`
 * @param {Function} [p.MemoryStore]     classe du magasin mémoire
 * @param {object}   [p.logger]
 * @returns {{ store: object, shared: boolean }}
 */
function createSharedLimiterStore({
  prefix,
  getClient = () => require("./redisClientAccessor").getClient(),
  loadRedisStore = defaultLoadRedisStore,
  MemoryStore = require("express-rate-limit").MemoryStore,
  logger = null,
} = {}) {
  const label = String(prefix || "");
  if (!/^rl:[a-z0-9-]+:$/.test(label)) {
    throw new Error(`sharedLimiterStore : préfixe invalide « ${label} » (attendu « rl:<nom>: »)`);
  }

  const log = logger || require("../utils/logger");
  const client = getClient();
  const RedisStore = client ? loadRedisStore() : null;

  if (!client || !RedisStore) {
    log.info(
      `[rate-limit] ${label} : comptage EN MÉMOIRE (Redis absent) — CONSÉQUENCE : ` +
        "plafond compté par instance."
    );
    return { store: new MemoryStore(), shared: false };
  }

  const store = createResilientStore({
    primary: neutralizeScriptLoadRejections(
      new RedisStore({
        prefix: label,
        sendCommand: (...args) => client.call(...args),
      }),
      { logger: log, label: "rate-limit" }
    ),
    fallback: new MemoryStore(),
    logger: log,
  });

  return { store, shared: true };
}

module.exports = { createSharedLimiterStore };
