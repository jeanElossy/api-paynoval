"use strict";

const monerailsAdapter = require("./mobilemoney/monerailsAdapter");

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

/**
 * ═══ MOBILE MONEY : UN SEUL EXÉCUTANT, MONERAILS (2026-12-14) ═════════════
 *
 * Le client choisit un OPÉRATEUR (Orange, MTN, Moov, Wave) ; l'ordre réel est
 * exécuté par l'agrégateur Monerails, l'opérateur n'étant qu'un champ de
 * l'ordre. PayNoval n'a AUCUN contrat direct avec un opérateur : les anciens
 * adaptateurs par opérateur (`waveAdapter`, `orangeAdapter`, `mtnAdapter`,
 * `moovAdapter`, jamais branchés à un opérateur réel) ont été SUPPRIMÉS sur
 * décision de l'utilisateur du 2026-12-14. Pratique des fintechs du corridor
 * (Chipper Cash, LemFi, Taptap Send…) : un agrégateur, derrière une
 * interface d'adaptateur — un second agrégateur se brancherait ici, sans
 * toucher le moteur.
 *
 * La table des opérateurs reste CLOSE : un opérateur inconnu lève, il n'est
 * jamais confié à Monerails « au cas où ». La simulation suit le même
 * aiguillage (voir `getProviderAdapter`).
 */
// Catalogue unique (`monerailsRules.MOBILE_MONEY_OPERATOR_CATALOG`) : zone XOF
// ouverte le 2026-12-15 (Mixx, Celtiis, Coris, Airtel, Djamo…).
const MOBILE_MONEY_OPERATORS = Object.freeze(
  Object.keys(require("./monerails/monerailsRules").MOBILE_MONEY_OPERATOR_CATALOG)
);

function getMobileMoneyAdapter(provider) {
  const name = norm(provider);
  if (name === "monerails" || MOBILE_MONEY_OPERATORS.includes(name)) return monerailsAdapter;
  throw new Error(`Unsupported mobile money provider: ${provider}`);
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
    const real = resolveRealAdapter({ rail, provider });
    return getSandboxAdapter({ rail: norm(rail), realAdapter: real });
  }

  // Dans l'environnement de simulation, aucun rail réel ne s'ouvre, quel que
  // soit le mode porté par l'appelant.
  assertRealRailAllowed({ appEnv, rail, provider });

  const adapter = resolveRealAdapter({ rail, provider });
  const normalizedRail = norm(rail);

  return getTxMetrics().instrumentAdapter(adapter, {
    rail: normalizedRail,
    // `adapter.provider` est le nom CANONIQUE ("visa_direct"), là où l'argument
    // peut être un alias ("visa-direct"). Étiqueter avec l'alias créerait deux
    // séries pour un même prestataire.
    provider: adapter?.provider || provider,
  });
}

function resolveRealAdapter({ rail, provider }) {
  const normalizedRail = norm(rail);

  let adapter;

  switch (normalizedRail) {
    case "mobilemoney":
    case "mobile_money":
    case "mobile-money":
      adapter = getMobileMoneyAdapter(provider);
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

    case "interac":
      // Virement Interac (2026-12-16) : un seul prestataire, Interac en direct.
      if (norm(provider) !== "interac") throw new Error(`Unsupported interac provider: ${provider}`);
      adapter = require("./interac/interacAdapter");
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
 * — c'est la définition de la capacité absente, pas un repli. Monerails ne
 * l'offre pas (2026-12-14) : en réel, la réponse est donc `UNSUPPORTED` et
 * l'envoi continue par le lien de réclamation ; la simulation, elle, rend un
 * nom fictif selon son scénario.
 */
async function lookupAccountName({ rail, provider, mode, phoneE164, userId = null, appEnv = APP_ENV }) {
  const resolvedMode = requireMode(mode, `nom du titulaire ${norm(rail)}/${norm(provider)}`);
  const adapter = getProviderAdapter({ rail, provider, mode: resolvedMode, appEnv });

  if (typeof adapter?.lookupAccountName !== "function") return { supported: false };

  return adapter.lookupAccountName({ phoneE164, userId, mode: resolvedMode });
}

/**
 * Montants minimum et maximum d'un opérateur (2026-12-25), même aiguillage que
 * les ordres. `null` : inconnus, ou capacité absente chez ce prestataire.
 */
async function amountLimits({ rail, provider, mode, operator, country, currency, direction, appEnv = APP_ENV }) {
  const adapter = getProviderAdapter({ rail, provider, mode, appEnv });
  if (typeof adapter?.amountLimits !== "function") return null;
  return adapter.amountLimits({ operator, country, currency, direction });
}

module.exports = {
  getProviderAdapter,
  lookupAccountName,
  amountLimits,
  getMobileMoneyAdapter,
  MOBILE_MONEY_OPERATORS,
  // Pas de `getBankAdapter` : le rail bancaire a été retiré le 2026-08-26 (§1).
  getCardAdapter,
};