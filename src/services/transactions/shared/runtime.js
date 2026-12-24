"use strict";

/**
 * Runtime partagé transactions (LAZY / SAFE)
 *
 * Règles :
 * - User / Device => DB principale Users
 * - Transaction / Outbox / Notification / Ledger / Wallets => DB Transactions
 * - Balance utilisateur => TxWalletBalance
 * - Balance système / treasury => TxSystemBalance
 */

const mongoose = require("mongoose");
const axios = require("axios");
const config = require("../../../config");
const db = require("../../../config/db");

const validationService = require("../../../services/validationService");
const { logTransaction } = require("../../../services/aml");
const logger = require("../../../logger");
const { convertAmount } = require("../../../tools/currency");
const { normCur } = require("../../../utils/currency");
const generateTransactionRef = require("../../../utils/generateRef");
const { commitWithRetry } = require("../../../utils/commitWithRetry");
const {
  canUseSharedSession: sharedCanUseSession,
} = require("../../../utils/sharedSession");
const {
  runWithTransaction,
  isTransactionLevelError,
} = require("../../../utils/transactionRunner");

const {
  reserveSenderFunds,
  captureSenderReserve,
  releaseSenderReserve,
  creditReceiverFunds,
  debitReceiverFunds,
  refundSenderFunds,
  creditTreasuryRevenue,
  chargeCancellationFee,
  createLedgerEntry,
  resolveTreasuryFromSystemType,
  getTreasuryUserIdBySystemType,
  normalizeTreasurySystemType,
  TREASURY_SYSTEM_TYPES,
  creditSystemWallet,
  debitSystemWallet,
  reverseTreasuryRevenue,
} = require("../../../services/ledgerService");

const {
  normalizePricingSnapshot,
  buildTreasuryRevenueBreakdown,
  roundMoney,
} = require("../../../services/pricingSnapshotNormalizer");

const {
  assertTransition,
} = require("../../../services/transactionStateMachine");

let _usersConn = null;
let _txConn = null;

let _User = null;
let _Device = null;
let _Notification = null;
let _NotificationOutbox = null;
let _ReferralOutbox = null;
let _Transaction = null;
let _UserWalletBalance = null;
let _SystemBalance = null;
let _LedgerEntry = null;

const PRINCIPAL_URL = config.principalUrl;
const GATEWAY_URL = config.gatewayUrl;
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || config.internalToken || "";

function clean(value) {
  return String(value || "").trim();
}

const TREASURY_ENV_BY_SYSTEM_TYPE = Object.freeze({
  REFERRAL_TREASURY: clean(process.env.REFERRAL_TREASURY_USER_ID),
  FEES_TREASURY: clean(process.env.FEES_TREASURY_USER_ID),
  OPERATIONS_TREASURY: clean(process.env.OPERATIONS_TREASURY_USER_ID),
  CAGNOTTE_FEES_TREASURY: clean(process.env.CAGNOTTE_FEES_TREASURY_USER_ID),
  FX_MARGIN_TREASURY: clean(process.env.FX_MARGIN_TREASURY_USER_ID),
});

function getUsersConnectionSafe() {
  if (_usersConn && _usersConn.readyState === 1) {
    return _usersConn;
  }

  _usersConn = db.getUsersConn();
  return _usersConn;
}

function getTxConnectionSafe() {
  if (_txConn && _txConn.readyState === 1) {
    return _txConn;
  }

  _txConn = db.getTxConn();
  return _txConn;
}

function getUserModel() {
  if (_User) return _User;

  /**
   * IMPORTANT :
   * User doit pointer vers la DB principale Users.
   * C’est ce modèle qui permet au tx-core de lire :
   * - country
   * - currency
   * - accountStatus
   * - isBlocked
   * - hiddenFromTransfers
   * - isSystem
   * - systemType
   */
  _User = require("../../../models/User")(getUsersConnectionSafe());
  return _User;
}

function getDeviceModel() {
  if (_Device) return _Device;

  _Device = require("../../../models/Device")(getUsersConnectionSafe());
  return _Device;
}

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * DEUX BASES, DEUX FILES, ET UN NOM QUI NE DISAIT PAS LAQUELLE
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `Notification` et `Outbox` existent dans LES DEUX bases — `config/db.js` les
 * enregistre sur la connexion transactions, et la connexion users les porte
 * aussi. Le nom seul ne disait donc pas où l'on écrivait, et se tromper ne
 * produisait aucune erreur : juste une notification que personne ne lira.
 *
 * La répartition réelle, mesurée le 2026-08-19 :
 *
 *   paynoval.notifications                   172 documents — lue par le MOBILE
 *   paynoval.outboxes                         52 documents — drainée par le
 *                                             worker du backend principal
 *   api_transactions_paynoval.outboxes         0 document  — file des
 *                                             ÉVÉNEMENTS DE PARRAINAGE,
 *                                             drainée par referralOutboxWorker
 *   api_transactions_paynoval.notifications    0 document  — personne
 *
 * Les deux Outbox sont donc légitimes, mais pour des usages différents. C'est
 * l'ambiguïté du nom qui était le défaut, pas la présence de deux files : un
 * `Outbox` sans qualificatif invite à écrire dans la mauvaise.
 * `shared/notifications.js` y est effectivement tombé, et rien ne l'a signalé
 * puisque le seul symptôme est une notification qui n'arrive jamais.
 *
 * Trois accesseurs explicites remplacent donc le nom ambigu, et `Outbox` LÈVE
 * désormais une erreur : mieux vaut un démarrage qui échoue bruyamment qu'un
 * message perdu en silence.
 */

/** Notifications lues par le mobile. Toujours la base users. */
function getNotificationModel() {
  if (_Notification) return _Notification;

  _Notification = require("../../../models/Notification")(
    getUsersConnectionSafe()
  );

  return _Notification;
}

/** File des notifications, drainée par le worker du backend principal. */
function getNotificationOutboxModel() {
  if (_NotificationOutbox) return _NotificationOutbox;

  _NotificationOutbox = require("../../../models/Outbox")(
    getUsersConnectionSafe()
  );

  return _NotificationOutbox;
}

/**
 * File des événements de parrainage, drainée par `referralOutboxWorker` — qui
 * vit dans CE service et lit bien la base transactions.
 */
function getReferralOutboxModel() {
  if (_ReferralOutbox) return _ReferralOutbox;

  _ReferralOutbox = require("../../../models/Outbox")(getTxConnectionSafe());
  return _ReferralOutbox;
}

/**
 * Ancien nom, volontairement inutilisable.
 *
 * Il ne désignait rien de précis et pointait vers la file du parrainage, où
 * les notifications se perdaient sans bruit. Le laisser fonctionner en le
 * rebranchant serait pire : un appelant qui voulait vraiment la file du
 * parrainage écrirait alors dans celle des notifications, avec le même silence
 * dans l'autre sens.
 */
function getOutboxModel() {
  throw new Error(
    "runtime.Outbox est ambigu : deux Outbox coexistent. " +
      "Utiliser NotificationOutbox (base users, drainée par le backend) " +
      "ou ReferralOutbox (base transactions, drainée par referralOutboxWorker)."
  );
}

function getTransactionModel() {
  if (_Transaction) return _Transaction;

  _Transaction = require("../../../models/Transaction")(getTxConnectionSafe());
  return _Transaction;
}

function getUserWalletBalanceModel() {
  if (_UserWalletBalance) return _UserWalletBalance;

  _UserWalletBalance = require("../../../models/TxWalletBalance")(
    getTxConnectionSafe()
  );

  return _UserWalletBalance;
}

function getSystemBalanceModel() {
  if (_SystemBalance) return _SystemBalance;

  try {
    _SystemBalance = require("../../../models/TxSystemBalance")(
      getTxConnectionSafe()
    );
  } catch (err) {
    logger?.warn?.("[runtime] TxSystemBalance model indisponible", {
      message: err?.message || String(err),
    });

    _SystemBalance = null;
  }

  return _SystemBalance;
}

function getBalanceModel() {
  return getUserWalletBalanceModel();
}

function getLedgerEntryModel() {
  if (_LedgerEntry) return _LedgerEntry;

  _LedgerEntry = require("../../../models/LedgerEntry")(getTxConnectionSafe());
  return _LedgerEntry;
}

/**
 * Le prédicat vit dans `utils/sharedSession.js`, en un seul exemplaire.
 *
 * Il en existait une seconde définition dans `services/ledgerService.js`, plus
 * permissive — elle acceptait une session sans transaction —, ce qui faisait
 * partir les écritures du grand livre dans un régime différent de celui de la
 * transaction elle-même. Voir l'en-tête de ce module.
 */
function canUseSharedSession() {
  return sharedCanUseSession(getUsersConnectionSafe, getTxConnectionSafe);
}

async function startTxSession() {
  const txConn = getTxConnectionSafe();

  if (typeof txConn?.startSession === "function") {
    return txConn.startSession();
  }

  return mongoose.startSession();
}

function maybeSessionOpts(session) {
  return canUseSharedSession() && session ? { session } : {};
}

function safeEndSession(session) {
  try {
    session?.endSession?.();
  } catch {}
}

/**
 * Valide la transaction, avec le rejeu du pilote sur
 * `UnknownTransactionCommitResult`. La logique de rejeu vit dans
 * `utils/commitWithRetry.js` — sans dépendance, donc testable et importable
 * depuis les contrôleurs qui ne peuvent pas charger ce runtime (il touche
 * `getTxConn()` au chargement).
 *
 * ⚠️ DETTE CONNUE : le rejeu du COMMIT est désormais uniforme, mais 14 chemins
 * ouvrent encore une transaction sans rejouer l'OPÉRATION ENTIÈRE sur
 * `TransientTransactionError` (conflit d'écriture). Le remède standard est
 * `session.withTransaction()` ; il suppose d'abord de sortir les `res.json()`
 * du périmètre transactionnel, sans quoi un rejeu enverrait deux réponses HTTP.
 */
async function safeCommit(session) {
  if (!canUseSharedSession() || !session) return;

  await commitWithRetry(session, {
    onRetry: () => logger?.warn?.("[TX] commit incertain, nouvelle tentative"),
  });
}

/**
 * Exécute une unité de travail dans une transaction, avec le rejeu du pilote.
 *
 * C'EST LA FAÇON STANDARD, ET ELLE N'EST PAS DE NOUS : `session.withTransaction()`
 * rejoue le corps sur `TransientTransactionError` (conflit d'écriture) ET rejoue
 * le commit sur `UnknownTransactionCommitResult`, dans une fenêtre de 120 s. On
 * n'écrit donc aucune boucle : on appelle celle du pilote.
 *
 * Le seul ajout est le mode dégradé — quand les deux bases ne partagent pas de
 * client, aucune transaction n'est possible et le corps s'exécute tel quel,
 * exactement comme le faisait l'ancien `if (canUseSharedSession())`.
 *
 * ⚠️ LE CORPS DOIT ÊTRE REJOUABLE. Il peut s'exécuter plusieurs fois. Donc :
 *   - aucun envoi de réponse HTTP à l'intérieur (`res.json`, `res.status`) ;
 *   - aucun appel réseau, aucun envoi de notification — cela passe par l'Outbox,
 *     écrit dans la même transaction et livré après coup par le worker ;
 *   - toute écriture doit rester protégée par ses gardes d'idempotence
 *     (`fundsReserved`, `fundsCaptured`, `beneficiaryCredited`…).
 *
 * La valeur retournée par le corps est celle retournée par cette fonction.
 */
async function runInTransaction(session, fn) {
  if (!session || !canUseSharedSession()) {
    return fn(session);
  }

  // Le rejeu et la capture du retour vivent dans `utils/transactionRunner.js`,
  // sans dépendance, donc testables. Ici on ne garde que le mode dégradé.
  return runWithTransaction(session, fn);
}

async function safeAbort(session) {
  if (!canUseSharedSession() || !session) return;

  try {
    await session.abortTransaction();
  } catch {}
}

function assertTreasuryConfig() {
  const missing = [];

  for (const systemType of Object.keys(TREASURY_ENV_BY_SYSTEM_TYPE)) {
    if (!TREASURY_ENV_BY_SYSTEM_TYPE[systemType]) {
      missing.push(systemType);
    }
  }

  if (missing.length) {
    throw new Error(
      `Variables treasury manquantes: ${missing.join(", ")}`
    );
  }

  return true;
}

function getRuntime() {
  return {
    mongoose,
    axios,
    config,

    usersConn: getUsersConnectionSafe(),
    txConn: getTxConnectionSafe(),

    User: getUserModel(),
    Device: getDeviceModel(),
    Notification: getNotificationModel(),
    NotificationOutbox: getNotificationOutboxModel(),
    ReferralOutbox: getReferralOutboxModel(),
    Transaction: getTransactionModel(),
    Balance: getBalanceModel(),
    UserWalletBalance: getUserWalletBalanceModel(),
    SystemBalance: getSystemBalanceModel(),
    LedgerEntry: getLedgerEntryModel(),

    validationService,
    logTransaction,
    logger,
    convertAmount,
    normCur,
    generateTransactionRef,

    reserveSenderFunds,
    captureSenderReserve,
    releaseSenderReserve,
    creditReceiverFunds,
    debitReceiverFunds,
    refundSenderFunds,
    creditTreasuryRevenue,
    chargeCancellationFee,
    createLedgerEntry,
    creditSystemWallet,
    debitSystemWallet,
    reverseTreasuryRevenue,

    resolveTreasuryFromSystemType,
    getTreasuryUserIdBySystemType,
    normalizeTreasurySystemType,
    TREASURY_SYSTEM_TYPES,
    TREASURY_ENV_BY_SYSTEM_TYPE,
    assertTreasuryConfig,

    normalizePricingSnapshot,
    buildTreasuryRevenueBreakdown,
    roundMoney,

    assertTransition,

    PRINCIPAL_URL,
    GATEWAY_URL,
    INTERNAL_TOKEN,

    CAN_USE_SHARED_SESSION: canUseSharedSession(),
    canUseSharedSession,
    startTxSession,
    maybeSessionOpts,
    safeCommit,
    runInTransaction,
    safeAbort,
    safeEndSession,

    getUsersConnectionSafe,
    getTxConnectionSafe,

    getUserModel,
    getDeviceModel,
    getNotificationModel,
    getNotificationOutboxModel,
    getReferralOutboxModel,
    getTransactionModel,
    getBalanceModel,
    getUserWalletBalanceModel,
    getSystemBalanceModel,
    getLedgerEntryModel,
  };
}


/**
 * LIAISON PARESSEUSE DES MODÈLES
 * ---------------------------------------------------------------------------
 * `runtime.Transaction`, `runtime.User`… sont des getters : ils résolvent la
 * connexion Mongo au premier accès. Mais huit fichiers les déstructuraient au
 * niveau module —
 *
 *     const { User, Transaction } = require("../shared/runtime");
 *
 * — ce qui déclenchait la résolution AU CHARGEMENT du fichier, annulant
 * exactement la paresse que ces getters existent pour offrir. Conséquence : ni
 * ces handlers ni les contrôleurs qui les importent ne pouvaient être chargés
 * hors d'un serveur démarré, et toute logique qu'on voulait tester devait être
 * extraite ailleurs. Le dépôt en porte les traces
 * (`utils/txMoneyFields.js`, `utils/commitWithRetry.js`).
 *
 * `lazyModels()` rend des proxys : chaque accès de propriété — `.findById`,
 * `.find`, `.updateOne` — va chercher le vrai modèle à ce moment-là. Les sites
 * d'appel restent identiques au caractère près, et plus rien ne se résout à
 * l'import.
 *
 * @param {string[]} names Noms de getters de ce runtime.
 * @returns {Record<string, object>}
 */
/**
 * COUTURE D'INJECTION — LE PAS SUIVANT VERS LA VRAIE DI
 * ---------------------------------------------------------------------------
 * La liaison paresseuse corrige l'explosion à l'import, mais elle laisse un
 * singleton global : un test peut charger un contrôleur, il ne peut toujours
 * pas lui SUBSTITUER un modèle. Or c'est cette substitution qui fait la
 * différence entre « ça se charge » et « c'est testable ».
 *
 * Ce registre est la couture qui le permet, sans convertir les 45 000 lignes du
 * service à l'injection en un seul passage. Un test pose des faux modèles,
 * exerce le contrôleur, puis restaure. La migration vers une injection
 * explicite — signature par signature — peut ensuite se faire fichier par
 * fichier, sans big bang.
 *
 *     const runtime = require("…/runtime");
 *     runtime.overrideModels({ Transaction: fakeTransactionModel });
 *     try { await handler(req, res, next); } finally { runtime.restoreModels(); }
 *
 * ⚠️ Réservé aux tests. Un appel en production ferait mentir tout le service sur
 * l'état réel de la base.
 */
const _overrides = new Map();

function overrideModels(models = {}) {
  for (const [name, value] of Object.entries(models)) {
    _overrides.set(name, value);
  }
}

function restoreModels(names = null) {
  if (!names) {
    _overrides.clear();
    return;
  }

  for (const name of [].concat(names)) {
    _overrides.delete(name);
  }
}

/**
 * Enveloppe un getter de modèle pour qu'il honore une substitution.
 *
 * C'est ce qui rend la couture universelle : `runtime.Transaction`,
 * `lazyModels(["Transaction"])` et une déstructuration passent tous par ici, et
 * voient donc le même modèle. Une couture que seule une voie d'accès
 * respecterait ne servirait à rien — les tests passeraient là où le code réel
 * échouerait.
 */
function modelGetter(name, resolver) {
  return () => (_overrides.has(name) ? _overrides.get(name) : resolver());
}

/** Rend le modèle substitué s'il en existe un, sinon le vrai. */
function resolveModel(name) {
  return runtime[name];
}

function lazyModels(names) {
  const out = {};

  for (const name of names) {
    out[name] = new Proxy(
      {},
      {
        get(_t, prop) {
          const model = resolveModel(name);

          if (prop === Symbol.toPrimitive || prop === "toString") {
            return () => `[LazyModel ${name}]`;
          }

          const value = model?.[prop];

          // Les méthodes de modèle Mongoose dépendent de `this` : on les lie.
          return typeof value === "function" ? value.bind(model) : value;
        },

        has(_t, prop) {
          return prop in (resolveModel(name) || {});
        },

        construct(_t, args) {
          const Model = resolveModel(name);
          return new Model(...args);
        },

        apply(_t, thisArg, args) {
          return resolveModel(name).apply(thisArg, args);
        },
      }
    );
  }

  return out;
}

const runtime = {};

Object.defineProperties(runtime, {
  mongoose: { get: () => mongoose },
  axios: { get: () => axios },
  config: { get: () => config },

  validationService: { get: () => validationService },
  logTransaction: { get: () => logTransaction },
  logger: { get: () => logger },
  convertAmount: { get: () => convertAmount },
  normCur: { get: () => normCur },
  generateTransactionRef: { get: () => generateTransactionRef },

  reserveSenderFunds: { get: () => reserveSenderFunds },
  captureSenderReserve: { get: () => captureSenderReserve },
  releaseSenderReserve: { get: () => releaseSenderReserve },
  creditReceiverFunds: { get: () => creditReceiverFunds },
  debitReceiverFunds: { get: () => debitReceiverFunds },
  refundSenderFunds: { get: () => refundSenderFunds },
  creditTreasuryRevenue: { get: () => creditTreasuryRevenue },
  chargeCancellationFee: { get: () => chargeCancellationFee },
  createLedgerEntry: { get: () => createLedgerEntry },
  creditSystemWallet: { get: () => creditSystemWallet },
  debitSystemWallet: { get: () => debitSystemWallet },
  reverseTreasuryRevenue: { get: () => reverseTreasuryRevenue },

  resolveTreasuryFromSystemType: {
    get: () => resolveTreasuryFromSystemType,
  },
  getTreasuryUserIdBySystemType: {
    get: () => getTreasuryUserIdBySystemType,
  },
  normalizeTreasurySystemType: {
    get: () => normalizeTreasurySystemType,
  },
  TREASURY_SYSTEM_TYPES: {
    get: () => TREASURY_SYSTEM_TYPES,
  },
  TREASURY_ENV_BY_SYSTEM_TYPE: {
    get: () => TREASURY_ENV_BY_SYSTEM_TYPE,
  },
  assertTreasuryConfig: {
    get: () => assertTreasuryConfig,
  },

  normalizePricingSnapshot: {
    get: () => normalizePricingSnapshot,
  },
  buildTreasuryRevenueBreakdown: {
    get: () => buildTreasuryRevenueBreakdown,
  },
  roundMoney: {
    get: () => roundMoney,
  },

  assertTransition: {
    get: () => assertTransition,
  },

  PRINCIPAL_URL: {
    get: () => PRINCIPAL_URL,
  },
  GATEWAY_URL: {
    get: () => GATEWAY_URL,
  },
  INTERNAL_TOKEN: {
    get: () => INTERNAL_TOKEN,
  },

  /**
   * Important :
   * Ne pas figer CAN_USE_SHARED_SESSION au chargement du fichier.
   * Les connexions peuvent ne pas être prêtes au moment du require().
   */
  CAN_USE_SHARED_SESSION: {
    get: () => canUseSharedSession(),
  },

  usersConn: {
    get: () => getUsersConnectionSafe(),
  },
  txConn: {
    get: () => getTxConnectionSafe(),
  },

  User: {
    get: modelGetter("User", getUserModel),
  },
  Device: {
    get: modelGetter("Device", getDeviceModel),
  },
  Notification: {
    get: modelGetter("Notification", getNotificationModel),
  },
  /**
   * `Outbox` lève : voir l'explication au-dessus de `getOutboxModel`. Le getter
   * est conservé pour que l'erreur soit explicite plutôt qu'un `undefined` qui
   * planterait plus loin, sur un appel de méthode, loin de la cause.
   */
  Outbox: {
    get: modelGetter("Outbox", getOutboxModel),
  },
  NotificationOutbox: {
    get: modelGetter("NotificationOutbox", getNotificationOutboxModel),
  },
  ReferralOutbox: {
    get: modelGetter("ReferralOutbox", getReferralOutboxModel),
  },
  Transaction: {
    get: modelGetter("Transaction", getTransactionModel),
  },
  Balance: {
    get: modelGetter("Balance", getBalanceModel),
  },
  UserWalletBalance: {
    get: modelGetter("UserWalletBalance", getUserWalletBalanceModel),
  },
  SystemBalance: {
    get: modelGetter("SystemBalance", getSystemBalanceModel),
  },
  LedgerEntry: {
    get: modelGetter("LedgerEntry", getLedgerEntryModel),
  },

  getUsersConnectionSafe: {
    get: () => getUsersConnectionSafe,
  },
  getTxConnectionSafe: {
    get: () => getTxConnectionSafe,
  },

  getUserModel: {
    get: () => getUserModel,
  },
  getDeviceModel: {
    get: () => getDeviceModel,
  },
  getNotificationModel: {
    get: () => getNotificationModel,
  },
  getNotificationOutboxModel: {
    get: () => getNotificationOutboxModel,
  },
  getReferralOutboxModel: {
    get: () => getReferralOutboxModel,
  },
  getTransactionModel: {
    get: () => getTransactionModel,
  },
  getBalanceModel: {
    get: () => getBalanceModel,
  },
  getUserWalletBalanceModel: {
    get: () => getUserWalletBalanceModel,
  },
  getSystemBalanceModel: {
    get: () => getSystemBalanceModel,
  },
  getLedgerEntryModel: {
    get: () => getLedgerEntryModel,
  },

  canUseSharedSession: {
    get: () => canUseSharedSession,
  },
  startTxSession: {
    get: () => startTxSession,
  },
  maybeSessionOpts: {
    get: () => maybeSessionOpts,
  },
  safeCommit: {
    get: () => safeCommit,
  },
  runInTransaction: {
    get: () => runInTransaction,
  },
  isTransactionLevelError: {
    get: () => isTransactionLevelError,
  },
  safeAbort: {
    get: () => safeAbort,
  },
  safeEndSession: {
    get: () => safeEndSession,
  },

  getRuntime: {
    get: () => getRuntime,
  },

  lazyModels: {
    get: () => lazyModels,
  },
  overrideModels: {
    get: () => overrideModels,
  },
  restoreModels: {
    get: () => restoreModels,
  },
});

module.exports = runtime;