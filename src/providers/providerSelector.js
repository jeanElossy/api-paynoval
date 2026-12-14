"use strict";

const waveAdapter = require("./mobilemoney/waveAdapter");
const orangeAdapter = require("./mobilemoney/orangeAdapter");
const mtnAdapter = require("./mobilemoney/mtnAdapter");
const moovAdapter = require("./mobilemoney/moovAdapter");
const monerailsAdapter = require("./mobilemoney/monerailsAdapter");
const { MOBILE_MONEY_PSPS, resolveMobileMoneyPsp } = require("./mobileMoneyPsp");

/**
 * ⚠️ AUCUN ADAPTER BANCAIRE. Le rail « bank » a été RETIRÉ le 2026-08-26.
 *
 * Le §1 de l'architecture cible est explicite : il n'y a aucun rail bancaire
 * direct, et il ne faut en créer un que si cela devient explicitement
 * nécessaire. Du code bancaire existait pourtant — un adapter générique, un
 * exécuteur, et un routage. Il contredisait la cible et donnait l'illusion
 * d'un rail disponible.
 *
 * PayNoval démarre sur trois rails, et trois seulement : transferts internes,
 * mobile money, cartes.
 *
 * Ne pas « remettre au cas où » : un rail présent dans le code finit par être
 * proposé, et un rail proposé sans contrat accepte des ordres que personne
 * n'exécute — le défaut n°1 de l'audit d'architecture.
 */

const visaDirectAdapter = require("./card/visaDirectAdapter");

const { getTxMetrics } = require("../services/txMetrics");
const { ACCOUNT_MODES, requireMode } = require("../utils/accountMode");
const { getSandboxAdapter } = require("./sandbox/sandboxAdapters");
const { APP_ENV } = require("../services/appEnv");
const { assertRealRailAllowed } = require("../services/sandboxEnvironment");

function norm(v) {
  return String(v || "").trim().toLowerCase();
}

function getMobileMoneyAdapter(provider) {
  switch (norm(provider)) {
    case "wave":
      return waveAdapter;
    case "orange":
      return orangeAdapter;
    case "mtn":
      return mtnAdapter;
    case "moov":
      return moovAdapter;
    case "monerails":
      return monerailsAdapter;
    default:
      throw new Error(`Unsupported mobile money provider: ${provider}`);
  }
}

/**
 * ═══ QUI EXÉCUTE LE MOBILE MONEY RÉEL (2026-12-14) ═══════════════════════
 *
 * Le client choisit un OPÉRATEUR (Orange, MTN, Moov, Wave) ; le prestataire qui
 * exécute l'ordre est un autre axe. Depuis le partenariat Monerails (décision
 * de l'utilisateur du 2026-12-14), TOUT ordre mobile money RÉEL passe par
 * l'agrégateur Monerails, l'opérateur devenant un champ de l'ordre.
 *
 *   MOBILE_MONEY_PSP=monerails  (défaut) adaptateur Monerails
 *   MOBILE_MONEY_PSP=legacy      anciens adaptateurs par opérateur (jamais
 *                                branchés à un opérateur réel : simulés hors
 *                                production, refusés en production)
 *
 * Une valeur inconnue REFUSE (503) au lieu de retomber sur l'un ou l'autre :
 * une faute de frappe ne choisit pas qui reçoit les ordres de paiement.
 *
 * La SIMULATION suit le même aiguillage : un compte de simulation reçoit
 * l'homologue de simulation de l'adaptateur réel (voir `getProviderAdapter`).
 *
 * La règle elle-même vit dans `mobileMoneyPsp.js`, partagée avec le rapport de
 * démarrage.
 */

function routeLiveMobileMoney(provider, env = process.env) {
  // L'opérateur est validé d'abord, avec la même table que la simulation :
  // un opérateur inconnu lève, quel que soit le prestataire.
  const operatorAdapter = getMobileMoneyAdapter(provider);
  if (operatorAdapter === monerailsAdapter) return monerailsAdapter;

  return resolveMobileMoneyPsp(env) === "monerails" ? monerailsAdapter : operatorAdapter;
}

function getCardAdapter(provider) {
  switch (norm(provider)) {
    case "stripe":
      /**
       * REFUS EXPLICITE, comme pour le rail bancaire retiré avant lui.
       *
       * Stripe est sorti du périmètre le 2026-09-08 et son adapter a été
       * SUPPRIMÉ. Une transaction héritée peut encore porter ce prestataire :
       * elle doit lever ici, bruyamment, plutôt que d'être routée vers un
       * adapter de remplacement. Router un ordre Stripe vers Visa Direct
       * déplacerait de l'argent par un chemin que personne n'a choisi.
       */
      throw new Error(
        "Stripe a été retiré de PayNoval (2026-09-08) — aucun adapter ne le sert. " +
          "Le rail carte est servi par Visa Direct, et le sera par le partenaire " +
          "multi-réseaux à venir."
      );

    case "visa_direct":
    case "visadirect":
    case "visa-direct":
      return visaDirectAdapter;
    default:
      throw new Error(`Unsupported card provider: ${provider}`);
  }
}

/**
 * Résout l'adapter d'un couple {rail, prestataire}.
 *
 * ═══ POINT UNIQUE D'INSTRUMENTATION ══════════════════════════════════════
 *
 * Tout appel prestataire réel passe par ici. C'est ce qui permet de mesurer la
 * latence et le taux d'erreur des prestataires en enveloppant **un seul**
 * endroit, plutôt que sept adapters atteints par cinq exécuteurs et plusieurs
 * chemins (confirmation, webhook, relance administrative).
 *
 * Instrumenter les sites d'appel garantirait d'en oublier un — et un chemin non
 * mesuré est pire qu'aucune mesure : il fausse les moyennes sans se signaler.
 *
 * ⚠️ L'enveloppe mesure et relaie, elle ne change rien : la valeur de retour est
 * rendue telle quelle, une exception est comptée puis relancée. Tant que
 * `server.js` n'a pas posé l'instance de métriques, `instrumentAdapter` est
 * l'identité — les appels fonctionnent exactement comme avant, simplement non
 * mesurés. Voir `services/txMetrics.js`.
 */
/**
 * ═══ LE MODE CHOISIT LE MONDE — EN UN SEUL ENDROIT ═══════════════════════
 *
 * `mode` est OBLIGATOIRE (`utils/accountMode.js`). C'est ici, et nulle part
 * ailleurs, que se décide si un ordre part chez un vrai prestataire ou chez
 * son homologue de simulation (`providers/sandbox/`). Aucun handler ne teste
 * « est-ce un compte de démo ? » : il passe le mode de sa transaction, et la
 * fabrique rend l'adapter qui va avec — même interface, même contrat.
 *
 * Un mode absent LÈVE (règle B.2) : un appelant oublié ne doit pas pouvoir
 * router un ordre de simulation vers un vrai rail, ni l'inverse.
 *
 * L'adapter de simulation n'est PAS instrumenté : ses latences fabriquées
 * fausseraient les mesures des vrais prestataires.
 */
function getProviderAdapter({ rail, provider, mode, appEnv = APP_ENV }) {
  const resolvedMode = requireMode(mode, `adapter ${norm(rail)}/${norm(provider)}`);

  if (resolvedMode === ACCOUNT_MODES.SANDBOX) {
    // Le vrai adapter est résolu d'abord : il valide le couple rail /
    // prestataire avec EXACTEMENT les mêmes règles (rail retiré, prestataire
    // inconnu, Stripe). Aucun appel n'est fait sur lui.
    // Même aiguillage que le réel (Monerails pour le mobile money) : l'homologue
    // de simulation porte le nom du prestataire qui exécuterait l'ordre réel.
    const real = resolveRealAdapter({ rail, provider, route: true });
    return getSandboxAdapter({ rail: norm(rail), realAdapter: real });
  }

  // Dans l'environnement de simulation, aucun rail réel ne s'ouvre, quel que
  // soit le mode porté par l'appelant.
  assertRealRailAllowed({ appEnv, rail, provider });

  const adapter = resolveRealAdapter({ rail, provider, route: true });
  const normalizedRail = norm(rail);

  return getTxMetrics().instrumentAdapter(adapter, {
    rail: normalizedRail,
    // `adapter.provider` est le nom CANONIQUE ("visa_direct"), là où l'argument
    // peut être un alias ("visa-direct"). Étiqueter avec l'alias créerait deux
    // séries pour un même prestataire.
    provider: adapter?.provider || provider,
  });
}

function resolveRealAdapter({ rail, provider, route = false }) {
  const normalizedRail = norm(rail);

  let adapter;

  switch (normalizedRail) {
    case "mobilemoney":
    case "mobile_money":
    case "mobile-money":
      // `route` : aiguillage vers le prestataire qui exécute (Monerails par
      // défaut, `MOBILE_MONEY_PSP`). Sans lui : l'adaptateur de l'opérateur.
      adapter = route ? routeLiveMobileMoney(provider) : getMobileMoneyAdapter(provider);
      break;

    case "bank":
    case "bank_transfer":
    case "bank-transfer":
      /**
       * REFUS EXPLICITE, et non un repli silencieux.
       *
       * Une transaction héritée peut encore porter ce rail. Elle doit lever
       * ici, bruyamment, plutôt que d'être routée vers un adapter de
       * remplacement : router un ordre bancaire vers un autre rail déplacerait
       * de l'argent par un chemin que personne n'a choisi.
       */
      throw new Error(
        "Le rail bancaire a été retiré de PayNoval (§1) — aucun adapter ne le sert. " +
          "PayNoval opère sur trois rails : interne, mobile money, cartes."
      );

    case "card":
      adapter = getCardAdapter(provider);
      break;

    default:
      throw new Error(`Unsupported rail: ${rail}`);
  }

  return adapter;
}

/**
 * ═══ NOM DU TITULAIRE D'UN NUMÉRO (2026-12-12) ════════════════════════════
 *
 * Même aiguillage que les ordres, et pour la même raison : `mode` est
 * OBLIGATOIRE, et c'est lui seul qui choisit l'opérateur réel ou son homologue
 * de simulation. Un compte live n'obtient jamais un nom fictif ; un compte de
 * simulation n'interroge jamais un vrai opérateur.
 *
 * Un adaptateur sans cette capacité ne « vérifie » rien : `{ supported: false }`
 * — c'est la définition de la capacité absente, pas un repli. Tous les
 * adaptateurs actuels l'exposent (verrouillé par `test/sandboxMode.test.js` et
 * `test/payoutRecipientVerify.test.js`).
 */
async function lookupAccountName({ rail, provider, mode, phoneE164, userId = null, appEnv = APP_ENV }) {
  const resolvedMode = requireMode(mode, `nom du titulaire ${norm(rail)}/${norm(provider)}`);
  const adapter = getProviderAdapter({ rail, provider, mode: resolvedMode, appEnv });

  if (typeof adapter?.lookupAccountName !== "function") return { supported: false };

  return adapter.lookupAccountName({ phoneE164, userId, mode: resolvedMode });
}

module.exports = {
  getProviderAdapter,
  lookupAccountName,
  getMobileMoneyAdapter,
  resolveMobileMoneyPsp,
  routeLiveMobileMoney,
  MOBILE_MONEY_PSPS,
  // Pas de `getBankAdapter` : le rail bancaire a été retiré le 2026-08-26 (§1).
  getCardAdapter,
};