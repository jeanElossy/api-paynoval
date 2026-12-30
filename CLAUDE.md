# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> Les explications, commentaires et messages d'erreur de ce dépôt sont en **français** (convention `.claude/context/conventions.md`). Le code reste en anglais. Règles de collaboration transverses → [`../CLAUDE.md`](../CLAUDE.md) ; vue d'ensemble de l'écosystème → [`../.claude/context/ecosystem.md`](../.claude/context/ecosystem.md).

## Vue d'ensemble

`paynoval-transactions-service` (« TX Core ») est le micro-service financier de PayNoval : il détient les soldes, le grand livre et la machine à états des transactions. Node 24, CommonJS, Express 4, Mongoose 9 (depuis le 2026-12-23 ; règles : `test/mongooseNine.test.js`). **Pas de TypeScript, pas d'étape de build, pas de linter configuré.**

Il n'héberge **pas** le back-office admin (qui reste dans le backend principal) : il expose des routes utilisateur protégées par JWT et des routes `/internal/*` protégées par token interne, appelées par le backend principal et l'API Gateway.

## Commandes

```bash
npm install
npm run dev      # nodemon src/server.js
npm start        # node src/server.js
npm test         # node --test "test/**/*.test.js" — runner natif, aucune dépendance
node --test test/userScopeQuery.test.js  # un seul fichier

npm run reconcile:transactions           # reconciliation DEUX AXES (lecture seule)
npm run replay:settlements -- --dry-run  # ce qui SERAIT rejoue, sans rien faire
npm run replay:settlements               # ⚠️ DEPLACE DE L'ARGENT (voir plus bas)
npm run reconcile:referral               # reconciliation des versements de parrainage
npm run verify:referral-idempotency      # 100 tentatives simultanees -> 1 versement

node scripts/seedBalance.js              # solde de test (utilise MONGO_URI_USERS)
npm run migrate:account-mode -- --target=test   # pose `mode` (simulation par défaut)
```

**Une suite de tests existe depuis le 2026-08-18** (elle n'existait pas avant, plusieurs sections de ce fichier le disaient) : runner natif `node:test`, aucune dépendance ajoutée, logique pure uniquement — aucun test ne démarre le service ni n'ouvre de connexion Mongo. **68 tests au 2026-08-19** (28 initiaux + 40 ajoutés : idempotence du parrainage, signature des webhooks, tokens internes, rejeu du commit, exécution transactionnelle, clés d'idempotence de l'API). Le glob est indispensable : `node --test test/` résout `test/` comme un module CommonJS et échoue en `MODULE_NOT_FOUND` sur Node 22.

**Cette contrainte n'existe plus depuis le 2026-08-25.** Elle disait : « `require` d'un contrôleur charge `src/config.js`, donc `dotenv-safe`, qui échoue sans `.env` complet ; une logique qu'on veut tester doit donc vivre dans un module sans dépendance de configuration ». C'était un contournement, pas un choix d'architecture — et il a façonné le découpage du dépôt (`utils/commitWithRetry.js`, `utils/txMoneyFields.js`, `utils/userScopeQuery.js` n'existent séparément que pour cela).

Deux verrous ont été levés :

1. **La configuration ne valide plus au `require`.** [src/config.js](src/config.js) expose `buildConfig(env)` — fonction **pure**, à qui on passe l'environnement — et un proxy paresseux qui charge au premier accès. La validation est un **acte explicite du point d'entrée** : `server.js` appelle `config.load({ strict: true })` et refuse de démarrer en nommant les variables absentes. Le contrôle est plus strict qu'avant (il s'applique désormais aussi en développement, où l'erreur était avalée).

2. **Les modèles Mongo ne se résolvent plus à l'import.** `runtime.lazyModels([...])` rend des proxys qui vont chercher le modèle au moment de l'usage. Les huit fichiers qui déstructuraient `const { Transaction } = require(".../runtime")` au premier niveau annulaient la paresse des getters ; ils passent désormais par `lazyModels`.

**Conséquence pratique : un contrôleur se teste directement.** `runtime.overrideModels({ Transaction: faux })` substitue un modèle, `runtime.restoreModels()` restaure. La substitution est honorée par toutes les voies d'accès (`runtime.X`, `lazyModels`, déstructuration) — voir [test/handlerTestability.test.js](test/handlerTestability.test.js), qui exerce le vrai `listInternal` sans base ni serveur.

Extraire un module pur reste une **bonne pratique** (*functional core, imperative shell*, comme chez Stripe et Adyen) — mais c'est désormais un choix de conception, plus une obligation technique. La couture `overrideModels` est le point d'appui pour migrer progressivement vers une injection de dépendances explicite, fichier par fichier.

Surfaces utiles au runtime : `/docs` (Swagger, protégé par JWT + rôle admin/developer/superadmin en production), `/openapi.yaml`, `/openapi.json`.

## Configuration

- Le module de config est le **fichier** [src/config.js](src/config.js) — attention, un **dossier** [src/config/](src/config/) existe aussi (`db.js`, `cancellationFees.js`) ; `require("./config")` résout vers le fichier, pas vers le dossier.
- `dotenv-safe` valide `.env` **contre `.env.example`** (dev uniquement ; en production les variables viennent de la plateforme). Ajouter une variable requise implique de l'ajouter à [.env.example](.env.example), sinon le démarrage dev casse.
- `.env.example` est **incomplet** par rapport aux variables réellement lues. Pour la liste réelle : `grep -roE "process\.env\.[A-Z0-9_]+" src | sort -u`. Familles importantes :
  - trésoreries : `FEES_TREASURY_USER_ID`, `FX_MARGIN_TREASURY_USER_ID`, `REFERRAL_TREASURY_USER_ID`, `OPERATIONS_TREASURY_USER_ID`, `CAGNOTTE_FEES_TREASURY_USER_ID` ;
  - tokens internes : `GATEWAY_INTERNAL_TOKEN`, `PRINCIPAL_INTERNAL_TOKEN`, `TX_CORE_INTERNAL_TOKEN`, `INTERNAL_TOKEN` (legacy, fallback partout) ;
  - providers : `MONERAILS_*` (TOUT le mobile money réel — voir « Mobile money réel par Monerails ») et `VISA_DIRECT_*` (carte : `_BASE_URL`, `_API_KEY`, `_WEBHOOK_SECRET`, `_MOCK`). Les variables `WAVE_*`, `ORANGE_*`, `MTN_*`, `MOOV_*` n'existent plus depuis le 2026-12-14 (adaptateurs par opérateur supprimés : aucun contrat direct avec un opérateur). ⚠️ `STRIPE_*` et `BANK_GENERIC_*` étaient encore listés ici au 2026-09-09 alors que les deux rails ont été **retirés** — le rail carte est `visa_direct`, et le rail bancaire n'existe plus (`test/noBankRail.test.js`) ;
  - worker : `TX_AUTO_CANCEL_WORKER`, `TX_AUTO_CANCEL_INTERVAL_MS`, `TX_AUTO_CANCEL_AFTER_DAYS`, `TX_AUTO_CANCEL_REQUIRED`.
- `<PROVIDER>_MOCK=true` fait tourner un adapter sans appel réseau réel — c'est le mode de développement local. Carte seulement : l'adaptateur Monerails n'a AUCUN mode simulé (sans clé conforme, il refuse en 503) ; la simulation du mobile money passe par le mode `sandbox` des comptes.
- Deux variables **optionnelles** introduites le 2026-08-19, volontairement **absentes de `.env.example`** (les y mettre les rendrait obligatoires et casserait le démarrage) :
  - `MONGO_SHARE_CLIENT=off` — rétablit deux `MongoClient` distincts, donc l'ancien mode sans transaction. Bascule de secours.
  - `WEBHOOK_ALLOW_UNSIGNED=true` — accepte les webhooks non signés **hors production uniquement**. Sans elle, un webhook sans secret configuré est refusé (voir ci-dessous).
- Tarification (2026-09-16), toutes **optionnelles** et absentes de `.env.example` pour la même raison :
  - `PRICING_QUOTE_REQUIRED` — le devis est **exigé par défaut**. `false` n'est une dérogation qu'**hors production** ; en production elle est ignorée et le démarrage le dit (`quoteConsumption.regimeDevis`).
  - `PRICING_FX_MARKET_DEVIATION_MAX_PERCENT` (défaut 10) — écart maximal au marché d'un taux imposé (`OVERRIDE`) ou d'un ajustement absolu (`DELTA_ABS`), jugé au dépôt ET à l'approbation (`fxModes.assertFxWithinMarket`). Un taux client supérieur au marché est toujours refusé.
  - `PRICING_QUOTE_RETENTION_DAYS` (défaut 540) — conservation d'un devis **consommé** (l'index TTL ne l'efface plus avec l'offre).
  - Un taux de change ne s'écrit **jamais** par `dec2` (helper des montants) : `decRate` / `utils/money.formatRate`. Garde : `test/pricing/rateStorage.test.js`. Rattrapage : `npm run backfill:transaction-rates` (simulation), `-- --apply` pour écrire.

## Les deux bases MongoDB (point le plus structurant)

[src/config/db.js](src/config/db.js) ouvre **deux connexions** :

| Connexion | Obtenue par | Modèles enregistrés |
|---|---|---|
| Users (connexion mongoose par défaut) | `getUsersConn()` | `User`, `Device` |
| Transactions | `getTxConn()` | `Transaction`, `Outbox`, `Notification`, `LedgerEntry`, `TxWalletBalance`, `TxSystemBalance`, `ReferralPayout` |

**Depuis le 2026-08-19, les deux connexions partagent le même `MongoClient`** quand les
deux URI ne diffèrent que par le nom de la base (même serveur, mêmes identifiants, mêmes
options) : la connexion transactions est alors obtenue par `usersConn.useDb(...)` et non
plus par `mongoose.createConnection()`. C'est la condition pour qu'une transaction Mongo
couvre les deux bases.

Auparavant, deux clients distincts étaient toujours ouverts, donc
`runtime.canUseSharedSession()` renvoyait **toujours `false`** et **tout le mouvement
d'argent tournait sans transaction**, silencieusement. Deux clusters distincts, ou deux
comptes aux droits différents, retombent sur l'ancien comportement. `MONGO_SHARE_CLIENT=off`
le restaure sans redéploiement. Le régime effectif est journalisé au démarrage
(« Transactions Mongo ACTIVES / INACTIVES ») — il ne faut plus le deviner.

**Tous les modèles sont des factories** : `module.exports = (conn) => conn.models.X || conn.model("X", schema)`. Il ne faut jamais faire `require("../models/Transaction").findOne(...)` — toujours `require("../models/Transaction")(conn)` avec la **bonne** connexion. `User` est enregistré sur les deux connexions ; la source de vérité profil (`country`, `accountStatus`, `isBlocked`, `isSystem`…) est la base **Users**.

[src/services/transactions/shared/runtime.js](src/services/transactions/shared/runtime.js) est l'accès canonique : un objet à getters paresseux qui expose modèles, connexions, helpers ledger et helpers de session. **Utiliser `runtime` plutôt que de résoudre les modèles à la main** dans les handlers de transaction.

Conséquence sur les sessions Mongo : `runtime.canUseSharedSession()` n'est vrai que si les deux connexions partagent le même client Mongo. Les handlers utilisent donc `startTxSession()` / `maybeSessionOpts(session)` / `safeCommit` / `safeAbort`, qui deviennent des no-op quand la session multi-documents n'est pas possible. Ne pas remplacer par `session.withTransaction()` inconditionnel.

**Le commit ne s'appelle jamais en direct.** Les 22 appels à `session.commitTransaction()` ont été migrés le 2026-08-19 vers `safeCommit(session)` (dans `runtime`) ou `commitWithRetry(session)` ([src/utils/commitWithRetry.js](src/utils/commitWithRetry.js), module pur, sans dépendance, utilisable depuis les contrôleurs qui ne peuvent pas charger `runtime` — celui-ci touche `getTxConn()` au chargement). Le rejeu applique la règle du pilote : sur `UnknownTransactionCommitResult`, on rejoue le commit dans une fenêtre de 120 s, exactement ce que fait `withTransaction()` en interne. Ce signal ne veut pas dire « échec » mais « je ne sais pas » : abandonner dessus revient à déclarer perdue une opération peut-être réussie. **Aucun nouveau code ne doit appeler `commitTransaction()` directement.**

⚠️ **Dette restante, assumée.** 14 chemins ouvrent une transaction sans rejouer l'**opération entière** sur `TransientTransactionError` (conflit d'écriture). Le remède standard est `session.withTransaction()`, mais il ne peut pas être appliqué mécaniquement ici : plusieurs de ces blocs contiennent des `return res.json(...)` **à l'intérieur** du périmètre transactionnel, et un rejeu enverrait deux réponses HTTP. La migration suppose donc d'abord de sortir l'envoi de la réponse du bloc — chantier à part, avec passage en préproduction.

## Chaîne de traitement d'une transaction

```
routes/*.js  →  controllers/transactionsController.js  →  services/transactions/handlers/*  →  services/ledgerService.js  →  models/*
```

- Les **routes** ([src/routes/transactionsRoutes.js](src/routes/transactionsRoutes.js)) portent : rate limit, middlewares de normalisation du payload (`normalizeProviderRails`, `normalizeInitiateBody`), validateurs `express-validator`, puis `requestValidator`, `requireTransactionEligibility`, `amlMiddleware`.
- Le **contrôleur** [src/controllers/transactionsController.js](src/controllers/transactionsController.js) ne contient aucune logique : il ré-exporte les handlers via `wrapController()` (log entrée/sortie + `next(err)`).
- Les **handlers** dans [src/services/transactions/handlers/](src/services/transactions/handlers/) contiennent toute la logique métier. `initiateByFlow` est l'aiguilleur : interne (`initiateInternal`) → externe sortant/entrant (`initiateExternalTransactions`), selon `funds` / `destination` / `provider` / `method`. Aucun aiguillage sandbox ici : voir « Mode simulation ».

### Flows et rails

`flow` (voir `FLOWS` dans [src/models/Transaction.js](src/models/Transaction.js)) est l'axe principal : `PAYNOVAL_INTERNAL_TRANSFER`, `*_COLLECTION_TO_PAYNOVAL` / `*_TO_PAYNOVAL` (entrant), `PAYNOVAL_TO_*_PAYOUT` (sortant). Le schéma en dérive les champs obligatoires (`sender` requis pour interne + payout, `receiver` pour interne + collecte) et la nécessité d'un challenge de sécurité.

### Machine à états

[src/services/transactionStateMachine.js](src/services/transactionStateMachine.js) est la seule autorité sur les transitions (`assertTransition(from, to)`). Toute nouvelle transition passe par ce fichier — ne pas écrire `tx.status = ...` sans vérifier la transition.

### Mouvement d'argent et idempotence

Le cycle est **réserver → capturer → créditer** et chaque étape est protégée par un booléen persistant sur la transaction : `fundsReserved`, `fundsCaptured`, `beneficiaryCredited`, `treasuryRevenueCredited`, `reserveReleased` (+ leurs `*At`). Les handlers testent systématiquement `if (!tx.fundsCaptured) { … }` afin qu'un rejeu ne double pas l'opération. **Conserver ce motif** dans tout nouveau code de règlement.

Les primitives sont dans [src/services/ledgerService.js](src/services/ledgerService.js) : `reserveSenderFunds`, `captureSenderReserve`, `releaseSenderReserve`, `creditReceiverFunds`, `debitReceiverFunds`, `refundSenderFunds`, `creditTreasuryRevenue`, `chargeCancellationFee`, `createLedgerEntry`. Les statics wallet (`reserve`, `captureReserve`, `releaseReserve`, `credit`, `debit`, `cancelReservedWithFee`) vivent sur [src/models/TxWalletBalance.js](src/models/TxWalletBalance.js) (collection `tx_wallet_balances`, unique `{user, currency}`, `optimisticConcurrency`).

Idempotence côté requête : `utils/idempotency.js` + index uniques partiels `{sender, idempotencyKey}` et `{userId, idempotencyKey}` sur `Transaction`.

### Idempotence de l'API (motif Stripe) — depuis le 2026-08-19

`middleware/idempotency.js` est posé sur `/initiate`, `/confirm`, `/cancel` et `/refund`, juste après `protect`. Quatre situations, quatre réponses :

| Situation | Réponse |
|---|---|
| clé inconnue | on exécute, et on fige la réponse |
| clé connue, même requête, terminée | **la réponse d'origine**, à l'identique, avec l'en-tête `Idempotency-Replayed: true` |
| clé connue, requête différente | `400` — rendre la réponse d'un virement à un autre serait mentir |
| clé connue, traitement en cours | `409` |

Les réponses **5xx ne sont pas figées** : une panne n'est pas un résultat, la clé est libérée pour que le rejeu reparte proprement. Les **4xx le sont** : un refus pour solde insuffisant est stable.

Le registre est `models/IdempotencyRecord.js` (collection `idempotency_records`, unique `{scope, key}`, TTL 24 h comme Stripe). La portée isole par utilisateur ET par endpoint. L'empreinte de requête utilise une sérialisation **stable** (clés triées) : sans elle, `{a,b}` et `{b,a}` donneraient deux empreintes et un rejeu légitime passerait pour une réutilisation abusive.

**L'exigence est déclarée par route, pas globalement.** `/initiate` (création + réservation de fonds) suit `IDEMPOTENCY_REQUIRED`, **aujourd'hui souple** — la variable n'est déclarée nulle part et le défaut du code vaut `false`. `/confirm`, `/cancel` et `/refund` sont marquées `required: false` **en dur** : ce sont des transitions d'état, déjà protégées par `assertTransition` et les drapeaux `fundsCaptured` / `beneficiaryCredited` / `reserveReleased` sous transaction Mongo — c'est le modèle de Wise, qui n'exige la clé que sur la création. Ne pas ajouter `IDEMPOTENCY_REQUIRED` à `.env.example` : ce fichier pilote le contrôle de présence de `dotenv-safe`, sa présence y rendrait la variable obligatoire dans le `.env` et casserait le démarrage. Le basculement se fait dans l'environnement Render. Le mobile en envoie une depuis cette version (`TransactionContext`, une clé **par intention de virement** — pas par appel, sinon elle ne protège de rien — libérée par `clearTransactionData()`). L'exigence sera activée une fois le parc à jour.

Avant cela, `utils/idempotency.js` existait mais `pickIdempotencyKey` **n'était appelée nulle part** : `/initiate` n'acceptait qu'un `body.idempotencyKey` optionnel, que le mobile n'envoyait pas. Un double appui réservait donc les fonds deux fois, la seconde réservation n'étant libérée que par le worker d'annulation, des jours plus tard.

### Montants

Tous les montants sont des `Decimal128` en base, arrondis via `roundMoney(value, currency)` ([src/services/pricingSnapshotNormalizer.js](src/services/pricingSnapshotNormalizer.js)) et reconvertis en `Number` par le `toJSON` de `Transaction` (qui supprime aussi `securityCode`, `securityAnswerHash`, `verificationToken`, `attemptCount`, `lockedUntil`). Le prix appliqué est figé dans `pricingSnapshot` / `feeSnapshot` / `money` au moment de l'initiation — la confirmation **relit** ce snapshot au lieu de recalculer.

### Ledger et trésorerie

Double écriture dans `LedgerEntry` avec des `accountId` conventionnels : `user_wallet:<userId>:<CUR>` et `treasury:<SYSTEM_TYPE>:<userId>:<CUR>`. Les types de trésorerie autorisés sont fermés (`TREASURY_SYSTEM_TYPES`) et chacun résout son user id depuis une variable d'environnement. Revenus de frais → `FEES_TREASURY`, marge de change → `FX_MARGIN_TREASURY`.

## Providers externes et webhooks

- Adapters bas niveau par rail dans [src/providers/](src/providers/) : **deux rails, pas quatre** — mobilemoney (UN adaptateur, `monerailsAdapter`, pour les opérateurs orange/mtn/moov/wave ; les adaptateurs par opérateur ont été supprimés le 2026-12-14) et card (`visaDirectAdapter`). Chaque adapter normalise le statut provider vers `completed | processing | failed | cancelled | pending`. Le rail `bank` a été retiré (verrouillé par `test/noBankRail.test.js`) et `stripeAdapter.js` l'a été le 2026-09-08 : les transactions par carte passent par un partenaire Visa, jamais par Stripe. Un rail supprimé se **refuse**, il ne se substitue pas — voir `providerExecutorRegistry.js`.
- Au-dessus : `services/transactions/providers/` — `providerExecutorRegistry.resolveExecutor({flow, provider})` choisit l'executor ; l'executor passe le `mode` de la transaction à `getProviderAdapter`, qui choisit réel ou simulation.
- Webhooks entrants : `POST /webhooks/providers/:rail/:provider` → [src/controllers/providerWebhookController.js](src/controllers/providerWebhookController.js). La signature est vérifiée par `verifyHmacWebhook()` ([shared/webhookSecurity.js](src/services/transactions/shared/webhookSecurity.js)) : HMAC sur `rawBody` ou `${timestamp}.${rawBody}`, comparaison timing-safe, fenêtre de fraîcheur. **Si aucun secret n'est configuré, la requête est REFUSÉE** (`verified: false`, 401). Ce n'était pas le cas avant le 2026-08-19 : la fonction renvoyait `verified: true`, donc un oubli de variable d'environnement transformait l'endpoint en porte ouverte — n'importe qui pouvait forger un webhook de prestataire de paiement. Échappatoire de développement : `WEBHOOK_ALLOW_UNSIGNED=true`, **sans effet en production**. Le contrôleur exige par ailleurs un `verified === true` explicite : « tout sauf `false` » laissait passer un `undefined`.
- **Ordre de montage critique** dans [src/server.js](src/server.js) : `/webhooks/providers` est monté **avant** `mountSanitizers()` (`express-mongo-sanitize`, `xss-clean`, `hpp`) pour préserver la charge utile ; `express.json({ verify })` alimente `req.rawBody`, indispensable au HMAC. Ne pas déplacer ces appels.

## Réconciliation et rejeu — deux choses opposées, à ne pas confondre

Deux workers touchent aux flux financiers. Leur différence n'est pas technique,
elle est de nature, et elle décide de ce qu'on a le droit d'y ajouter :

| | `reconciliationScheduler` | `settlementReplay` |
|---|---|---|
| Fait quoi | lit, compare, **signale** | **règle** |
| Écrit de l'argent | jamais | oui |
| Par défaut | **actif** | **actif avec le rail réel** (API Monerails prête), éteint sinon |
| Variable | `RECONCILIATION_WORKER=false` pour couper | `SETTLEMENT_REPLAY_WORKER=false` pour couper, `true` pour forcer |
| À la demande | `npm run reconcile:transactions` | `npm run replay:settlements` |

**La réconciliation ne corrige RIEN.** C'est une règle absolue, écrite en tête de
`transactionReconciliationService.js` et de `providerReconciliationService.js` :
une réconciliation qui répare est une seconde source de mouvements d'argent,
déclenchée par un travail de fond que personne ne regarde. N'y ajoutez jamais
d'écriture financière.

**Le rejeu, lui, écrit — mais il n'invente rien.** Il termine un règlement que
nous avions DÉJÀ accepté : un rappel prestataire authentifié dont le traitement
s'est interrompu, et que plus personne ne réémettra. La formule qui sépare les
deux : *la réconciliation répare des écarts qu'elle déduit ; le rejeu achève un
engagement déjà pris.*

### Les deux axes de la réconciliation

1. **Interne** — portefeuille ↔ grand livre ↔ transaction. Peut être
   entièrement vert pendant que l'argent est perdu, s'il se trouve qu'on est
   *cohéremment* en désaccord avec le prestataire.
2. **Prestataire** — ce qu'il a dit (registre `provider_webhook_events`) contre
   ce qu'on a fait. Six écarts, dont `PROVIDER_SUCCESS_NOT_APPLIED` (le client a
   payé et n'a rien reçu) et `PROVIDER_FAILURE_APPLIED` (argent livré sans
   financement).

Le contrôle des silences prestataire (`SETTLEMENT_TIMEOUT`) se **saute** tant
que le registre est vide, et le rapport le dit : avant son premier
enregistrement, « aucun rappel reçu » et « on n'enregistrait pas encore » sont
indistinguables.

### L'invariant qui rend le rejeu sûr

Le rejeu **ne revérifie pas la signature** — le corps brut n'est plus conservé
(il portait le numéro et le nom du bénéficiaire). C'est sûr pour une seule
raison : `providerWebhookController` appelle `claimEvent` **après** la
vérification de signature et **avant** le règlement, ordre verrouillé par
`test/webhookIdempotency.test.js`. Le registre ne contient donc que des
événements déjà authentifiés.

⚠️ **Toute autre voie d'écriture dans `provider_webhook_events` casserait cet
invariant** et transformerait le rejeu en exécution de virements arbitraires. Il
n'y en a qu'une, et elle doit le rester.

### Le moteur de règlement est séparé du transport HTTP

`settleExternalTransaction(payload)` rend `{ statusCode, body }` ;
deux appelants (route signée, rejeu) exécutent **le même code** : une seconde
implémentation du règlement serait une seconde façon de créditer un bénéficiaire.
L'ancienne route interne `/transactions/webhooks/:provider` est retirée (410).
Ne remettez aucune règle métier dans le transport — elle échapperait au rejeu.

## Authentification — trois mécanismes coexistants

1. **JWT utilisateur** — `protect` ([src/middleware/authMiddleware.js](src/middleware/authMiddleware.js)) : HS256 via `JWT_SECRET`, ou RS256 via `JWKS_URI` si défini ; multi-audience. Rôles via `requireRole` ([middleware/requireRole.js](src/middleware/requireRole.js), signature `requireRole(['admin'])`) — noter le doublon `middleware/authz.js` qui exporte `{ requireRole }` et est utilisé par `server.js` pour `/docs`.
2. **Token interne** — en-tête `x-internal-token` (ou `x-paynoval-internal-token`), comparaison timing-safe. Deux gardes : `middleware/internalAuth.js` (`requireInternalAuth('gateway'|'principal'|'any')`, qui distingue l'appelant) et `middleware/verifyInternalToken.js` (tout service interne ; routes cagnotte, encaissement, remboursement et `/internal/admin`). Les sept copies locales ont disparu le 2026-12-24 : celle du remboursement ignorait `INTERNAL_TOKEN` et rendait 500. Ne pas en recréer.
3. **Éligibilité métier** — `requireTransactionEligibility` (email/téléphone vérifiés, KYC — exigé de TOUT compte depuis le 2026-10-07, plus d'exemption « entreprise » ni de KYB, `test/v1SingleAccountEligibility.test.js` —, statut du compte, rechargement du profil frais depuis la base Users) puis `amlMiddleware` (blacklist [src/aml/blacklist.json](src/aml/blacklist.json), limites, sanctions, alerte fraude). Ces deux middlewares s'appliquent à `/initiate` et `/confirm`, **pas** à `/cancel` (un compte bloqué doit pouvoir libérer ses fonds). La règle d'éligibilité seule (sans AML, sans toucher au corps) garde aussi `/payout-recipients/verify` depuis le 2026-12-13 (`requireVerifiedAccount`).
- **Criblage Sumsub de la contrepartie** (2026-12-15, `services/risk/sumsubTransactionScreening.js`) : avec `SANCTIONS_SCREENING_PROVIDER=sumsub`, chaque transaction est soumise à la surveillance des transactions de Sumsub en mode SYNCHRONE (`POST /resources/api/tm/applicants/{applicantId}/txns`), avec la CONTREPARTIE (nom et pays du bénéficiaire ; numéro en empreinte SHA-256 seulement). Décision en fermeture : seul `GREEN` terminé est propre ; `RED` ou action `reject` ⇒ BLOQUÉ ; en attente, à revoir, illisible, expéditeur sans identifiant Sumsub ou bénéficiaire sans nom ⇒ REVUE ; panne ⇒ politique `SANCTIONS_SCREENING_FAIL_CLOSED`. Avant : `callSumsubAml` relançait le seul contrôle de l'expéditeur et rendait toujours « propre » (nom du destinataire jamais criblé). Requête signée sur les octets exacts, sans redirection ; aucun corps de réponse du prestataire dans les journaux. Prérequis côté Sumsub : surveillance des transactions activée + préréglage « Counterparty Sanctions Screening ». Garde : `test/sumsubTransactionScreening.test.js`.

## Mode simulation (sandbox) — depuis le 2026-10-06, environnement dédié depuis le 2026-10-31

Contrat complet : [`../docs/architecture/sandbox.md`](../docs/architecture/sandbox.md). L'environnement `APP_ENV=sandbox` est la frontière (`services/sandboxEnvironment.js`, identique dans les trois services) ; aucun rail réel ne s'y ouvre (`assertRealRailAllowed`) et `/webhooks/providers` y rend 404. Le `mode` reste la seconde barrière. Scénarios : `timeout`, `invalid_destination`, `applyTo: next` consommé par `takeScenario`. Jeux de départ : `services/sandbox/demoDatasets.js`, lignes d'historique `internalImported`, contexte `sandbox_seed`, hors plafonds, aucun argent ne bouge. Modèle `livemode` de Stripe : chaque objet financier porte `mode: "live" | "sandbox"` (requis, immuable, SANS défaut) — `Transaction`, `LedgerEntry`, `TxWalletBalance` ; dérivé sur `TxSystemBalance` ; posé sur `AMLLog`, `TransactionReviewCase`, `CagnotteVaultPosition`, règlements de cagnotte, `CollectionIntent`.

- **Une seule définition** : `src/utils/accountMode.js` (pur). La base Users fait foi ; le jeton n'est qu'un contrôle de cohérence (`middleware/modeBoundary.js`, appliqué par `protect` à CHAQUE identité). `SANDBOX_MODE_ENABLED` ÉTEINT par défaut : fermée, aucune requête sandbox n'est servie et le worker de simulation ne démarre pas.
- **Aucune branche sandbox dans les handlers.** Le seul aiguillage réel / simulation est `providers/providerSelector.getProviderAdapter({ rail, provider, mode })` (mode OBLIGATOIRE) → `providers/sandbox/sandboxAdapters.js` (même interface, aucun réseau). L'ordre est enregistré (`SandboxProviderEvent`), et `services/sandbox/sandboxSettlementWorker.js` livre le rappel au MÊME `settleExternalTransaction` que les vrais prestataires, avec `sourceMode: "sandbox"` ; le moteur refuse un rappel venu de l'autre monde.
- **Grand livre** : `postDoubleEntry` / `createLedgerEntry` exigent `mode` ; les primitives le prennent de la transaction ; les portefeuilles filtrent sur le mode (`TxWalletBalance` lève `MODE_MISMATCH`). Trésoreries de simulation `SANDBOX_*` (`treasuryRegistry.treasurySystemTypeForMode`) ; balance par mode (`doubleEntry.computeTrialBalanceByMode`). Robinet : `ledgerService.applySandboxFunding` (contrepartie `system_clearing:SANDBOX_FUNDING`).
- **Cagnottes** : leur mode est relu dans la base Users (`services/cagnotte/cagnotteScope.js`) à chaque règlement ; paiement invité REFUSÉ sur une cagnotte de simulation.
- **Outils** (`/api/v1/sandbox/*`, 404 pour un compte live) : état, scénario (issue + délai), robinet, vider, réinitialiser (contre-écritures + fenêtre d'historique `historyStartsAt`, rien n'est effacé). Page 3DS de test : jeton haché à usage unique, page rendue par la passerelle. Provisionnement : `/api/v1/internal/sandbox/*` (backend).
- **Production seulement** : réconciliations, analytics de trésorerie, tableau de bord, liste admin (`?mode=` pour voir la simulation), surveillance AML, parrainage (`isReferralEligibleMode`), ajustements admin, paiements internes.
- **Migration** : `npm run migrate:account-mode -- --target=test` (simulation) puis `--apply --confirm=<baseTx>,<baseUsers>`. Indispensable AVANT de servir ce code : une transaction sans `mode` ne s'enregistre plus.
- Garde : `test/sandboxMode.test.js`.

## Dépôt et retrait mobile money : le numéro du compte seulement — depuis le 2026-12-26

Décision de l'utilisateur, qui remplace celle du 2026-11-04 : un dépôt vient du numéro d'inscription du compte et un retrait y va ; un autre numéro, c'est un TRANSFERT.

- **Une seule règle** : `services/transactions/withdrawOwnership.js#assertOwnPhone`, appliquée par le garde de route (`requireTrustedDepositPhone`), puis par l'initiation sur le profil relu en base, avant tout prix et toute écriture. Refus `403 DEPOSIT_PHONE_NOT_OWNER` / `WITHDRAW_PHONE_NOT_OWNER`, `…_PHONE_INVALID`, `…_OWN_PHONE_UNKNOWN`.
- **Plus de code SMS pour « prouver » un autre numéro** : `/phone-verification/status|start|verify` répondent selon la même règle, sans SMS. Le registre `TrustedDepositNumber`, `start` et `verify` du contrôleur ne servent plus (à supprimer avec l'accord de l'utilisateur).
- **Nom envoyé à l'opérateur** : le titulaire (`requireAccountHolderName`, `409 ACCOUNT_NAME_MISSING`), jamais « Source externe » ni un nom du corps. Carte : le porteur saisi, ou rien.
- Les participations d'INVITÉS à une cagnotte ne sont pas des dépôts : le numéro de l'invité reste accepté.
- Garde : `test/withdrawOwnership.test.js`.

## Identité sur les routes d'argent du client — depuis le 2026-12-13

`/transactions/initiate`, `/confirm` et `/cancel` : `protect` → `requireProvenUser`. Une identité seulement ASSERTÉE (jeton de service + `x-user-id`) ou un appel avec le seul jeton de service est refusé `401 USER_TOKEN_REQUIRED` : un jeton de service authentifie un SERVICE, jamais un client, et aucun service n'initie de paiement pour un client (la passerelle retransmet toujours le JWT ; le miroir du backend vise `/internal/transactions/import`). `requireTransactionEligibility` lit l'identité chez `protect` SEULEMENT (plus jamais `userId` / `senderEmail` du corps, plus de « recherche par e-mail » d'un autre compte) et ne rehausse jamais le rôle décidé par `protect`. `requireTransactionSignature` refuse une identité assertée au lieu de la dispenser. Constaté avant : avec le seul jeton de service, un paiement pouvait être initié au nom de n'importe quel compte, sans son appareil. Garde : `test/provenIdentityMoneyRoutes.test.js`.

## Réclamation d'un transfert par son destinataire — depuis le 2026-11-04

Contrat : [`../docs/architecture/transfer-claims.md`](../docs/architecture/transfer-claims.md). Un transfert vers un portefeuille mobile money ou une carte ne part plus chez le prestataire à l'initiation : fonds réservés, lien SMS au destinataire, qui fournit le code SMS **et** la réponse (`services/transferClaims/`, modèle `TransferClaim`, routes `/api/v1/transfer-claims/*` passerelle seule). Le versement ne part que de `claimService.release`, après un verrou `pending → processing`. `/confirm` refuse tout payout. **Le code est dans le SMS du lien** (2026-12-27, choix de l'utilisateur) : `sendLinkAfterCommit` tire le code, garde son empreinte (`linkCodeHash`, vit et meurt avec le lien) et l'envoie avec le lien ; `linkCodeSentAt` n'est posé que si le backend confirme `codeIncluded`. `/transfer-claims/code` n'est plus qu'un secours. Garde : `test/claimCodeInLinkSms.test.js`. **Renvoi du lien** (2026-12-16) : `POST /transactions/claim-link-resend` `{ transactionId }` — identité prouvée, PROPRIÉTAIRE seul, lien encore utilisable, 3 renvois au plus à une minute d'écart, lien RÉGÉNÉRÉ (l'ancien ne vaut plus rien), numéro de l'initiation inchangé ; échec du SMS ⇒ `503 LINK_SMS_FAILED`. Avant : un SMS du lien échoué à l'initiation ne pouvait jamais être renvoyé en réel. Envoi réel : backend `utils/sendSms.js` (Twilio : `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID` ou `TWILIO_PHONE_NUMBER`), lien `CLAIM_LINK_BASE_URL/<jeton>` (le backend exige un chemin `/r/<jeton>`). Variable **requise** pour ces transferts : `CLAIM_LINK_BASE_URL` (absente ⇒ refus, annoncé au démarrage). Frais d'annulation : un seul calcul (`cancellation.service.resolveCancellationFeeAmounts`), l'expéditeur seul paie.

**Identité du destinataire à la réclamation** (décision de l'utilisateur du 2026-12-15 ; `services/transferClaims/recipientIdentityRules.js`, `claimService.startIdentity` / `completeIdentity`, client signé `services/sumsub/sumsubClient.js`) : pièce + selfie (Sumsub) EXIGÉS au premier envoi vers ce numéro ou dès 200 000 F CFA (XOF, XAF) / 400 $ CA débités ; devise ou montant illisible ⇒ exigée. Figée à la création du lien (`identityCheck.required`, immuable). Ordre : code SMS + réponse (preuves, code consommé, `proofsVerifiedAt`) → `POST /transfer-claims/identity/start` (preuves de moins de 30 min ; crée le demandeur `claim-<id>` sur `SUMSUB_RECIPIENT_LEVEL_NAME` avec le nom annoncé en `fixedInfo`, rend un jeton SDK de 10 min) → `POST /identity/complete` (RELECTURE de l'état chez Sumsub, qui fait foi). Seul `GREEN` terminé ET nom lu sur la pièce concordant avec le nom annoncé (`namesMatch` : ordre / accents / casse ignorés, deux mots en commun) libère : verrou puis versement (`lockAndRelease`, chemin UNIQUE). `RED` final ⇒ lien BLOQUÉ (l'expéditeur annule, fonds rendus) ; nom différent, en attente de conformité ⇒ REVUE, rien ne part. Simulation : identité tenue pour vérifiée, aucun appel. Exigée mais Sumsub non configuré (`SUMSUB_APP_TOKEN`, `SUMSUB_SECRET_KEY`, `SUMSUB_RECIPIENT_LEVEL_NAME`) ⇒ `503 RECIPIENT_IDENTITY_UNAVAILABLE` à l'initiation, AVANT la réserve ; le démarrage l'annonce (`[claim-identity]`). Client Sumsub : hôte FIXE `https://api.sumsub.com`, octets signés = octets envoyés, aucune redirection, aucun corps de réponse journalisé ; l'identifiant du demandeur n'est jamais renvoyé au client. Passerelle : `/api/v1/transfer-claims/identity/start|complete` (jeton seul). Reste : page de réclamation `/r/:token` (site public, SDK web Sumsub) ; relance automatique d'une décision en attente quand la page est fermée. Garde : `test/recipientIdentityClaim.test.js`.

## Nom du titulaire avant l'envoi — depuis le 2026-12-12

Décision de l'utilisateur : le lien de réclamation reste la règle, INCHANGÉ ; on AJOUTE, avant l'envoi, le nom du titulaire du numéro, vérifié chez l'opérateur et montré MASQUÉ (« AWA K. »). Aucun argent ne bouge, rien n'est écrit.

- **Route** : `POST /api/v1/payout-recipients/verify` `{ rail, provider, phone }` (`routes/payoutRecipientsRoutes.js`) — `protect` → `requireProvenUser` (identité PROUVÉE par le JWT ; une identité assertée par `x-user-id` est refusée `401 USER_TOKEN_REQUIRED`) → `requireVerifiedAccount` → plafond par compte → contrôleur. Réponses : `{ success, verified: true, holderNameMasked }` ou `{ success, verified: false, reason: UNSUPPORTED | NOT_FOUND | UNAVAILABLE }`. Erreurs : `400 INVALID_REQUEST`, `400 RECIPIENT_PHONE_INVALID` (format international exigé, aucun indicatif deviné), `422 PAYOUT_RAIL_NOT_SUPPORTED`, `422 PAYOUT_PROVIDER_NOT_SUPPORTED`, `422 DESTINATION_COUNTRY_NOT_SUPPORTED`, `422 OPERATOR_NOT_ALLOWED_FOR_COUNTRY`, `429 RECIPIENT_VERIFY_RATE_LIMITED`.
- **Comptes vérifiés seulement** (décision du 2026-12-13) : `requireVerifiedAccount` (`middleware/requireTransactionEligibility.js`) est la MÊME règle que pour envoyer (`assertUserCanTransact`), avec les MÊMES codes et le MÊME corps de refus — `428 EMAIL_NOT_VERIFIED` / `PHONE_NOT_VERIFIED` / `KYC_REQUIRED`, `403 ACCOUNT_BLOCKED` / `ACCOUNT_PENDING` / `SYSTEM_ACCOUNT_NOT_ALLOWED`, `401 USER_NOT_AUTHENTICATED` / `USER_PROFILE_NOT_FOUND`. C'est une variante de la fabrique `createTransactionEligibilityGuard({ annotateBody: false })` : corps de la requête INTACT (le garde de `/initiate` y recopie l'instantané d'éligibilité, inchangé). Placée AVANT le plafond : un compte non éligible n'atteint jamais l'opérateur, il ne consomme pas de quota.
- **« Aucun compte pour ce numéro » BLOQUE l'envoi, côté serveur** (décision du 2026-12-13) : à l'initiation d'un `TRANSFER` vers un mobile money (`handlers/initiateExternalTransactions.js`, bloc de la réclamation, après les refus `RECIPIENT_PHONE_REQUIRED` / `CLAIM_LINK_UNCONFIGURED`), AVANT le prix, la réserve et le lien, `services/payoutRecipients/recipientAccountGate.js` interroge le MÊME service que la route (`verifyPayoutRecipient`, mode relu sur le profil, opérateur = `tx.provider`). Seule une réponse formelle `NOT_FOUND` refuse : `422 RECIPIENT_ACCOUNT_NOT_FOUND`, `{ success: false, status: 422, message, code }`, rien n'est réservé. `UNSUPPORTED` (la production aujourd'hui), `UNAVAILABLE`, une panne ou une erreur ne bloquent PAS : journal `[recipient-gate]` (`userId` + code, jamais le numéro, le nom ni le message), et l'envoi continue par le lien. Ni le retrait vers soi, ni la carte. La consultation de l'initiation ne décompte pas le plafond de la route (bornée par celui de `/initiate`). Le refus est un 4xx : l'idempotence le FIGE pour sa clé — l'app repart avec une nouvelle clé après correction du numéro.
- **Règles pures** : `services/payoutRecipients/recipientNameRules.js` — périmètre dérivé de `COUNTRY_RULES` (pays et opérateurs), masquage (`maskHolderName`), verdict en fermeture (`toVerifyResponse` : seul `supported: true` + `outcome: "FOUND"` + nom exploitable vaut « vérifié »).
- **Capacité d'adaptateur** `lookupAccountName({ phoneE164 })`, aiguillée par `providerSelector.lookupAccountName({ rail, provider, mode })`, mode OBLIGATOIRE. Réel : **ABSENTE** — Monerails (seul exécutant du mobile money depuis le 2026-12-14) ne l'offre pas, la carte non plus : `{ supported: false }` ⇒ `UNSUPPORTED`, l'envoi continue par le lien de réclamation. L'ancien module par opérateur (`accountNameLookup.js`, variables `<OPÉRATEUR>_NAME_LOOKUP_*`) a été supprimé avec les adaptateurs. Le démarrage annonce l'état (`[name-lookup]`).
- **Simulation** : `sandboxAdapters` lit le scénario SANS le consommer (`peekScenario`) — `invalid_destination` ⇒ introuvable, `timeout` ⇒ indisponible, sinon nom fictif déterministe (`sandboxScenario.sandboxHolderName`). Depuis le 2026-12-13, `invalid_destination` fait donc REFUSER l'initiation d'un transfert mobile money (422) ; un scénario `applyTo: next` reste alors en place et s'applique à l'opération prestataire suivante (retrait, carte, dépôt), qui le consomme comme avant.
- **Contre l'énumération** : 20 consultations / heure / compte (`middleware/recipientVerifyLimiter.js`), compteur Redis `rl:tx-core-recipient-verify:` sur le magasin résilient (`services/sharedLimiterStore.js`, mémoire sans Redis, annoncé) ; aucune exemption du jeton interne. Journal : `userId` + code de résultat, ni numéro ni nom.
- Gardes : `test/payoutRecipientVerify.test.js`, `test/recipientNameCheckRules.test.js` (règles du 2026-12-13).
- **Nom du destinataire d'un versement** (2026-12-15, `services/payoutRecipients/payoutRecipientName.js`) : transfert vers un tiers ⇒ `recipientName` OBLIGATOIRE (2 à 80 caractères, une lettre, jamais « Bénéficiaire externe ») sinon `400 RECIPIENT_NAME_REQUIRED` avant réservation ; retrait vers soi ⇒ nom KYC du compte (`409 ACCOUNT_NAME_MISSING`). L'exécuteur n'envoie jamais le texte de remplissage.
- **Garde-fou « nouveau numéro »** (décision de l'utilisateur du 2026-12-15, `services/payoutRecipients/newRecipientGuard.js`) : premier envoi vers un numéro que CE compte n'a jamais payé avec succès (réclamation de ce compte, ce numéro, ce monde, transaction `confirmed`) ⇒ plafond 100 000 F CFA (XOF, XAF) / 200 $ CA sur le montant débité (`403 NEW_RECIPIENT_LIMIT`, réponse `limit` + `currency`) et confirmation de l'expéditeur (`newRecipientAcknowledged: true`, sinon `428 NEW_RECIPIENT_CONFIRMATION_REQUIRED`). Devise sans plafond décidé ⇒ `422 NEW_RECIPIENT_CURRENCY_UNSUPPORTED`. Après le prix, AVANT la réservation. Index `claim_sender_recipient_phone` sur `transfer_claims` à poser par `npm run indexes:apply`. La passerelle déclare `newRecipientAcknowledged` (booléen strict). Garde : `test/newRecipientGuard.test.js`.
- **Ticket de vérification** (2026-12-13, choix de l'utilisateur ; modèle Confirmation / Verification of Payee) : la réponse de `/verify` porte `verificationTicket` (mobile money seulement), signé HMAC-SHA256 par une clé dérivée (HKDF, étiquette dédiée) de `HMAC_SECRET`, lié au compte + rail + opérateur canonique + numéro E.164 + issue, valable 15 min, SANS donnée personnelle lisible (`v1.<ISSUE>.<expiration>.<signature>`) — `services/payoutRecipients/verificationTicket.js`. L'app le joint à l'initiation (`recipientVerificationTicket`) : s'il vaut pour CETTE initiation, son issue s'applique (NOT_FOUND ⇒ 422) sans second appel à l'opérateur. Sinon (absent, autre numéro, falsifié, expiré — raison journalisée), l'initiation consulte elle-même, DÉCOMPTÉE dans le MÊME plafond que la route (`recipientVerifyQuota.js`, magasin et clé partagés) ; plafond atteint ou compteur illisible ⇒ pas de consultation, l'envoi continue par le lien. Sans `HMAC_SECRET` : tickets inactifs, annoncé au démarrage. Garde : `test/recipientVerificationTicket.test.js`.

## Mobile money réel par Monerails — depuis le 2026-12-14

Décision de l'utilisateur : TOUT ordre mobile money réel (encaissement, versement, participation d'invité à une cagnotte) passe par l'agrégateur **Monerails** (https://docs.monerails.com), l'opérateur (Orange, MTN, Moov, Wave) devenant un champ de l'ordre. L'utilisateur choisit et voit son OPÉRATEUR ; « Monerails » n'apparaît jamais dans l'app, un reçu, un code ou un message d'erreur.

- **Aiguillage** : `providers/providerSelector.getMobileMoneyAdapter` — tout opérateur de la table CLOSE `MOBILE_MONEY_OPERATORS` (`orange`, `mtn`, `moov`, `wave`) ⇒ l'adaptateur Monerails ; opérateur inconnu ⇒ refus, jamais confié à Monerails « au cas où ». La simulation emprunte le nom et les statuts de Monerails (`sandboxAdapters`, qui reproduit toute son interface : relecture « indisponible », code du payeur contrôlé). **Plus aucun adaptateur par opérateur ni bascule de secours** (supprimés le 2026-12-14 sur décision de l'utilisateur : PayNoval n'a aucun contrat direct avec un opérateur ; garde `test/monerails/monerailsRouting.test.js`). Un second agrégateur se brancherait derrière la même interface, sans toucher le moteur.
- **Code** : `providers/monerails/monerailsRules.js` (pur : clés, unités mineures, pays, numéro, opérateur, idempotence, statuts, classement des réponses, signature des rappels, consigne au payeur), `monerailsClient.js` (HTTP, hôte FIXE `https://api.monerails.com/v1`, aucune redirection suivie, contrôle `livemode` de chaque objet), `providers/mobilemoney/monerailsAdapter.js` (interface commune).
- **Variables** (Render ; **absentes de `.env.example`**, qui les rendrait obligatoires) : `MONERAILS_API_KEY` (`mr_test_` hors production, `mr_live_` en production — toute autre combinaison REFUSE : un serveur de recette pose `APP_ENV=staging`), `MONERAILS_WEBHOOK_SECRET` (+ `_PREVIOUS` pendant une rotation), optionnelles `MONERAILS_TIMEOUT_MS` (15 000, borné 2 000–60 000), `MONERAILS_WEBHOOK_TOLERANCE_SEC` (300), `MONERAILS_REDIRECT_HOSTS` (page d'opérateur : EN PRODUCTION l'adresse https rendue par Monerails est suivie, vrai nom de domaine exigé, site nouveau nommé au journal ; EN TEST seuls `pay.wave.com` et cette variable s'ouvrent, la page du simulateur n'ayant pas de serveur ; jamais l'adresse complète au journal). Le démarrage annonce l'état (`[providers] mobile money exécuté par Monerails…`) ; avec `PROVIDER_RAILS_ENABLED` listant un opérateur, Monerails non prêt REFUSE le démarrage.
- **Numéros de test (2026-12-26, accord de l'utilisateur)** : avec la clé `mr_test_` ET hors production seulement, `monerailsRules.phoneForOrder` remplace dans l'ordre envoyé le vrai numéro par celui de Monerails (les HUIT pays servis ; `TEST_PHONE_NUMBERS`), pour un dépôt, un retrait et un transfert. Versements de test fermés chez Monerails pour le moment : `declined` puis remboursement, normal. La transaction, les SMS et le reçu gardent le vrai numéro ; chaque remplacement est écrit au journal, sans numéro. `MONERAILS_TEST_PHONE_RESULT=failure` joue un échec. Clé réelle : jamais de remplacement. Un pays ajouté à `COUNTRY_RULES` sans y être traité fait échouer `test/monerails/testPhones.test.js`.
- **Issue inconnue ≠ échec** : délai, réseau, 5xx, 429, clé d'idempotence en cours ⇒ `uncertain: true`, transaction `processing`, fonds gardés (jamais rendus sur un doute). Solde Monerails insuffisant (402) ⇒ `liquidityHold: true`, `AWAITING_LIQUIDITY`. Refus 4xx ⇒ `ok: false`, fonds rendables. Montant fractionnaire REFUSÉ, jamais arrondi. Clé d'idempotence `paynoval:<collection|payout>:<référence>[:essai]`, référence = `client_reference`.
- **Rappels** (`/webhooks/providers/mobilemoney/monerails`) : signature `Monerail-Signature` (HMAC-SHA256 de `t.corpsBrut`, comparaison à temps constant, fraîcheur 300 s, deux secrets en rotation), monde (`livemode`) vérifié, puis **RELECTURE de l'objet chez Monerails** — la relecture fait foi (un « succès » annoncé mais échoué reste un échec) ; identifiant, référence, devise ou montant contredits ⇒ 401. Événement authentique sans règlement ⇒ 200 `ignored`, hors registre. Relecture impossible ⇒ 503 (Monerails réessaie ~42 h).
- **Verdict relu pendant que le client attend (2026-12-26, pratique de Stripe)** : `GET /transactions/:id` par son titulaire lance `refreshWatchedOrder` (`services/monerails/monerailsSync.js`) sans retarder la réponse : relecture chez Monerails (une toutes les 5 s par ordre, cinq à la fois), règlement par le moteur unique sur un verdict FINAL seulement. App fermée : `refreshRecentOrders` relit de même les ordres touchés depuis moins de 35 min, toutes les 30 s. ⚠️ Monerails n'interroge l'opérateur QUE lorsqu'on relit l'ordre (leur documentation, page « Collections ») : attendre leur rappel ne suffit pas. Complète le rappel, ne le remplace pas ; éteint avec `MONERAILS_SYNC_WORKER=false`. Avant, un rappel absent laissait un dépôt validé en attente 30 min.
- **Identité du règlement** (`services/settlement/settlementIdentity.js`, appelé par `settleExternalTransaction` après la frontière des modes, AVANT toute écriture) : références concordantes ; quand le montant est relu (`amountVerified`), montant ET devise EXACTEMENT ceux de l'ordre envoyé (versement : `amountTarget`/`currencyTarget` ; encaissement : `amountSource`/`currencySource`) ⇒ sinon 409 nommé. Même contrôle sur les encaissements d'invité (`collectionService.confirmCollection`). `amountVerified` est conservé au registre : le rejeu subit le même contrôle.
- **Messages** : codes publics NEUTRES (`PHONE_INVALID`, `AMOUNT_NOT_WHOLE`, `OPERATOR_REFUSED`, `OPERATOR_UNAVAILABLE`…), code précis de Monerails dans `raw.providerCode` (back-office). Une erreur de configuration prestataire montre au client `publicMessage` (« Paiement momentanément indisponible ») — jamais une variable ni un nom de prestataire (`middleware/errorHandler.js`).
- **Montant minimum et maximum par opérateur (2026-12-25)** : `GET /operators` (seule liste admise sans `livemode`, 3 s au plus), lue par `monerails/operatorLimits.js` (pur ; forme non documentée ⇒ liste fermée d'écritures, sinon INCONNU), gardée 10 min par l'adaptateur (`amountLimits`, 1 h si la relecture échoue). `services/limits/operatorAmountLimits.js` refuse en 422 `LIMIT_OPERATOR_MIN` / `LIMIT_OPERATOR_MAX` après le prix et AVANT toute réserve ou écriture (dépôt : montant payé ; retrait et transfert : montant versé ; invité de cagnotte aussi). Inconnu ⇒ l'opération continue et l'opérateur tranche, annoncé au journal. Prévenance pendant la saisie : `GET /api/v1/limits/operator`. Gardes : `test/monerails/operatorLimits.test.js`, `test/limits/operatorAmountLimits.test.js`.
- **Réclamation inchangée** : un transfert vers le mobile money d'un tiers ne part que de `claimService.release` (code SMS ET réponse de sécurité) ; un transfert PayNoval → PayNoval exige la réponse de sécurité. Garde : `test/monerails/monerailsRouting.test.js`.
- **Reprise des ordres** (`services/monerails/monerailsSync.js` + règles pures `monerailsSyncRules.js`, worker `monerails-sync` sous `withCronLock`, un tour toutes les 5 min — `MONERAILS_SYNC_INTERVAL_MS`) : relit chez Monerails les ordres `processing` à l'issue inconnue, en attente de liquidité ou sans rappel final depuis 30 min. Ordre trouvé ⇒ réglé sur son statut relu par `settleExternalTransaction` (jamais renvoyé) ; introuvable après 10 min de grâce ⇒ versement RENVOYÉ avec la MÊME clé (3 fois au plus, puis échec et remboursement), encaissement JAMAIS relancé chez le payeur (échec) ; attente de liquidité ⇒ nouvel essai à clé neuve (essai + 1) toutes les 15 min, échec et remboursement à 24 h ; deux ordres pour une référence, ordre introuvable par son identifiant ou bloqué 72 h ⇒ ANOMALIE journalisée, jamais tranchée seule. Renvoi et nouvel essai passent par `submitExternalExecution`. ACTIVE dès que l'API Monerails est prête (à la différence du rejeu : c'est le chemin NORMAL d'achèvement d'un agrégateur) ; interrupteur `MONERAILS_SYNC_WORKER=false` ; le démarrage dit sinon pourquoi elle ne tourne pas. État de reprise dans `metadata.monerailsSync` (`holdSince`, `lastAttemptAt`, `resubmits`), essai dans `metadata.providerAttempt`.
- **Remboursement d'un invité** (`services/cagnotte/guestRefund.js`) : nom donné par l'invité en payant (`payerDisplayName`) et pays LU sur l'indicatif du numéro (`monerailsRules.countryFromPhone`, jamais deviné) conservés dans `payout.recipientName` / `payout.country` ; liquidité insuffisante ⇒ coffre recrédité tout de suite (503 `PAYOUT_LIQUIDITY_UNAVAILABLE`) ; issue inconnue ⇒ `UNCERTAIN`, resoumettable sous la même référence ; montant relu ≠ montant envoyé ⇒ 409.
- **Rappels par la passerelle** : URL publique `https://api-gateway-8cgy.onrender.com/api/v1/provider-webhooks/mobilemoney/monerails` (relais du corps brut et de `Monerail-Signature`, liste fermée `RAILS` de `api-gateway/controllers/providerWebhooksController.js` : `mobilemoney` = `monerails` SEUL, un rappel au nom d'un opérateur est refusé).
- **Code de validation du payeur** (`services/transactions/handlers/payerCode.js`, 2026-12-14) : quand l'opérateur l'exige, l'initiation d'un dépôt rend `nextAction.type === "mobile_money_otp"` (types fermés, second filtre `providers/nextAction.sanitizeMobileMoneyNextAction`). Client : `POST /api/v1/transactions/payer-code` `{ transactionId, otp }` et `/payer-code-resend` — `protect` → `requireProvenUser` → plafond (5 codes, 3 renvois / opération / 15 min, `middleware/payerCodeLimiter.js`, compteurs `rl:tx-core-payer-code:`) ; PROPRIÉTAIRE seul (autrui ⇒ 404), dépôt `processing` accepté par l'opérateur (sinon 409 `PAYER_CODE_NOT_EXPECTED`). Invité de cagnotte : `POST /api/v1/collections/:reference/payer-code` et `/payer-code-resend` (jeton interne de la passerelle, plafond par encaissement, exemptés du plafond par IP). Réponse « en cours » seulement — aucun argent ne bouge, le rappel signé règle. Refus neutres : `422 PAYER_CODE_INVALID` / `PAYER_CODE_REFUSED`, `503 PAYER_CODE_UNAVAILABLE`, `429 PAYER_CODE_RATE_LIMITED`. Le code s'appelle `otp` (masqué des journaux), jamais renvoyé ni stocké.
- **Zone XOF en DESTINATION** (2026-12-15) : `COUNTRY_RULES` (`handlers/corridorValidation.js`) ouvre Sénégal, Bénin, Togo, Burkina Faso, Mali, Niger, Guinée-Bissau en RÉCEPTION mobile money seulement (`accountOpening: false`, dépôt et retrait vides ; les comptes restent au Canada et en Côte d'Ivoire). Chaque pays porte son code `iso` ; `getCountryRegion` ne vaut que pour un pays de COMPTE (un invité de cagnotte ou un client d'un pays de destination reste « non servi »). Opérateurs par pays = couverture Monerails lue le 2026-12-15 (figée par `test/v1Countries.test.js`) ; catalogue UNIQUE `monerailsRules.MOBILE_MONEY_OPERATOR_CATALOG` (code API + nom affiché : Orange, MTN, Moov, Wave, Djamo, Mixx by Yas = `free` au Sénégal et `tmoney` au Togo, E-money, Celtiis, Coris, Airtel, Amanata, Nita, Zamani), dont dérivent `providerSelector.MOBILE_MONEY_OPERATORS`, le validateur de `/initiate` et les alias du nom du titulaire. Indicatif du destinataire et détection du pays par le numéro lus dans `COUNTRY_RULES` (la liste en dur oubliait 229, 228, 227, 245) ; `utils/phone.js` : Niger, Guinée-Bissau, Bénin 8 à 10 chiffres. Tarification : la grille (`services/pricing/corridorGrid.js`) couvre les 7 pays ; un prix APPROUVÉ par corridor reste exigé (sinon `PRICING_UNAVAILABLE`). Conversion CAD → XOF : déjà en place (EUR + parité 655,957).
- **Rapprochement avec Monerails** (2026-12-15, LECTURE SEULE) : quatrième axe du tour de réconciliation (`reconciliationScheduler` → `services/reconciliation/monerailsReconciliationService.js`, règles pures `monerailsReconciliationRules.js`). Relit par référence (au plus 300 par tour) les ordres mobile money réels des 48 dernières heures : `MONERAILS_SUCCESS_NOT_APPLIED` (critique si nous avons déclaré l'échec), `MONERAILS_FAILURE_APPLIED`, `MONERAILS_AMOUNT_MISMATCH`, `MONERAILS_MISSING_FOR_SETTLED`, `MONERAILS_DUPLICATE_ORDERS` ; relecture indisponible = « non vérifiable », jamais un accord. Solde Monerails contre `MONERAILS_FLOAT_ALERT_<DEVISE>` (unités majeures, optionnelles) ⇒ `MONERAILS_FLOAT_LOW`. API non prête ⇒ axe sauté et dit ; un échec de l'axe n'interrompt pas les trois autres. N'écrit rien (garde dans le test).
- **Criblage et échappatoire** (2026-12-16, `utils/screeningGuard.js#railsBranches`) : une clé Monerails RÉELLE (`mr_live_`) compte comme un rail branché ⇒ `SANCTIONS_SCREENING_ALLOW_DISABLED` refusée au démarrage. Avant : la garde ne regardait que `ORANGE_BASE_URL`… (supprimées le 2026-12-14) et l'échappatoire serait restée acceptée avec de l'argent réel. Une clé de test ne compte pas (aucun argent ne bouge). Garde : `test/screeningGuard.test.js`.
- **Pas encore fait** (lots suivants) : Interac ; affichage de la consigne et saisie du code sur la page publique de cagnotte (site public : accord de l'utilisateur).
- Gardes : `test/monerails/*.test.js`.

## Rail Interac — lot 1 (2026-12-16)

Plan complet : `../.claude/memory/decisions.md` (« Rail Interac : plan en lots »). Virement Interac pour les comptes du CANADA, en CAD : DÉPÔT par demande d'argent (`INTERAC_COLLECTION_TO_PAYNOVAL`) et RETRAIT vers SES PROPRES coordonnées (`PAYNOVAL_TO_INTERAC_PAYOUT`) — jamais un transfert à un tiers (`validateInteracRail` refuse `INTERAC_WITHDRAW_ONLY` ; `normalizeAction` ramène « send » à « withdraw », c'est le TYPE qui tranche). `COUNTRY_RULES.canada` : dépôt / retrait `card` + `interac` ; réception d'un transfert : carte seulement.

- **Coordonnées** : e-mail et / ou téléphone VÉRIFIÉS du profil, fixés par le serveur dans `metadata.interacContact` (`services/transactions/shared/interacContact.js`), jamais une adresse du corps ; aucune ⇒ `409 INTERAC_CONTACT_MISSING` avant la réserve.
- **Adaptateur** `providers/interac/interacAdapter.js` : interface commune ; chaque opération RÉELLE refuse `503 INTERAC_NOT_INTEGRATED` (aucun appel inventé tant que la spécification n'est pas fournie) ; relecture ⇒ « inconnu ». Simulation : `sandboxAdapters` sert le rail `interac`. Exécuteur `providers/interacExecutor.js` (prestataire jamais lu de l'appelant).
- **Initiation** : Interac RÉEL refusé `503 INTERAC_UNAVAILABLE` AVANT toute réserve tant que `describeInterac().ready` est faux.
- **Lot 1 complété** (2026-12-16) : plafonds Interac CAD PROVISOIRES (3 000 / opération, 5 000 / 24 h, à valider par la conformité) ; contrôle de service : prestataire `interac`, dépôt = `money.deposit`, retrait = `money.withdraw`, transfert à un tiers = `money.transfer.interac` (fonctionnalité propre, fermable seule) ; prix `DEPOSIT_INTERAC_CA`, `WITHDRAW_INTERAC_CA`, `TRANSFER_INTERAC_CA_CAD` (méthode `INTERAC`, à approuver).
- **Transfert Interac à un TIERS** (décision du 2026-12-16, EN PLUS du dépôt / retrait vers soi) : `txType` EXIGÉ (`WITHDRAW` ou `TRANSFER`, sinon `422 INTERAC_OPERATION_TYPE_REQUIRED`) ; bénéficiaire = `body.interacRecipient` `{ name, email | phone +1 }` (liste fermée, `interacRecipientOf`, sinon `400 INTERAC_RECIPIENT_INVALID`) ; AUCUN lien de réclamation PayNoval (Interac prévient et authentifie le bénéficiaire) ; garde-fou du premier envoi par e-mail / numéro (`isFirstInteracTransferToRecipient`, virements Interac confirmés). `COUNTRY_RULES.canada.transferPayoutRails` = carte + interac. Réel FERMÉ comme le reste d'Interac.
- Restent : lots 2-5 (passerelle, Interac → mobile money, invités du Canada, app) ; la transmission réelle de la question / réponse ou du dépôt automatique Interac attend la spécification.
- Garde : `test/interacRail.test.js`.

## Déclarations réglementaires CANAFE — depuis le 2026-12-16

Télévirements internationaux à déclarer à CANAFE (EFTR) — sources CANAFE lues le 2026-12-16 : tout télévirement INTERNATIONAL (corridor figé `metadata.corridorLock` : le Canada d'un seul côté) de 10 000 $ CA ou plus, ou plusieurs de moins de 10 000 $ totalisant le seuil en 24 heures consécutives pour le même demandeur OU le même bénéficiaire (règle des 24 h) ; échéance 5 jours ouvrables. Montant en CAD = côté canadien du corridor.

- **Règles pures** `services/regulatory/eftrRules.js` : classement en fermeture (pays, montant CAD, date ou personne illisible ⇒ ANOMALIE, jamais « national » ni « sous le seuil ») ; échéance PRUDENTE (minuit UTC au début du 5e jour ouvrable, jours fériés non retranchés : jamais après l'échéance légale) ; fenêtre de 24 h encore ouverte ⇒ attend le tour suivant ; transaction déjà couverte ⇒ jamais redéclarée ; bénéficiaire en empreinte (numéro ou contact Interac jamais en clair) ; `requesterInfoGaps` (règle du voyage ≥ 1 000 $ CA : ce qui MANQUE au profil, jamais les valeurs).
- **Détection** `services/regulatory/eftrScanner.js`, worker `regulatory-eftr` toutes les heures sous `withCronLock` : transactions RÉELLES confirmées (ou confirmées puis remboursées) des 7 derniers jours ; crée les obligations par insertion conditionnée (`groupKey` unique) ; ne transmet rien, n'écrit rien d'autre. Journal : nombres seulement (créées, anomalies par code, échues ou à moins de 24 h). Interrupteur `REGULATORY_EFTR_WORKER=false` (annoncé avec sa conséquence).
- **Modèle** `RegulatoryReport` (`regulatory_reports`, champs de détection immuables, `history` en ajout seul) — index à poser par `npm run indexes:apply`.
- **Quatre-yeux** `services/regulatory/regulatoryReportService.js` : `pending → prepared` (« à déclarer » ou « non requise », motif ≥ 30 caractères pour « non requise ») `→ approved | not_required` (par une AUTRE personne, tenu aussi dans la mise à jour conditionnelle) `→ submitted` (numéro attribué par CANAFE). Refus ⇒ retour à `pending`. Rôles `compliance` / `superadmin`, auteur transmis par le backend. Routes internes `/internal/admin/regulatory-reports[/:id[/prepare|approve|reject|submitted]]`.
- Rien n'est transmis automatiquement à CANAFE (dépôt sur le portail officiel, puis référence inscrite). Déclarations d'opération douteuse / biens d'une personne inscrite / CENTIF : dossiers AML du backend.
- Garde : `test/regulatoryEftr.test.js`.

## Plafonds par opération — depuis le 2026-10-17

`services/limits/` — ce que font Wise, Revolut et PayPal. Trois plafonds par **opération** (`DEPOSIT`, `WITHDRAW`, `TRANSFER`) × **rail** (`paynoval`, `mobilemoney`, `card`) × **devise** : par opération, sur **24 h glissantes**, sur **30 jours glissants**.

- **Un seul point d'entrée** : `limitService.checkLimit` (appelé par `middleware/aml.js`, il REFUSE) et `describeLimits` (`GET /api/v1/limits?currency=XOF`, écran « Mes plafonds »). Même politique, même cumul : l'écran annonce exactement ce que le serveur appliquera. Refus `403` `LIMIT_PER_TRANSACTION` / `LIMIT_ROLLING_24H` / `LIMIT_ROLLING_30D` avec `{ limit, remaining, availableNow, releasesAt }` (+ `legacyCode` `AML_SINGLE_LIMIT` / `AML_DAILY_LIMIT` pour les apps installées). Cumul illisible ⇒ `503 AML_STATS_UNAVAILABLE`.
- **Cumul** (`limitUsage.js`) : opérations LANCÉES par le compte (`Transaction.userId`, une requête sur l'index `{ userId, createdAt }`) + participations de cagnotte ; hors `failed` / `cancelled` / `refunded` / `reversed` / `rejected` / `expired`. L'ancien cumul (`services/aml.js:getUserTransactionsStats`) comptait l'argent REÇU et les opérations échouées : il ne sert plus qu'aux signaux de vélocité.
- **`Transaction.operationType`** (immuable) : posé à l'initiation ; un type contraire au sens de l'argent est refusé (`TX_TYPE_FLOW_MISMATCH`, `externalTxType.typeOperationPourSens`). Historique sans type : un envoi externe compte comme retrait ET transfert (jamais sous-compté).
- **Gouvernance** (`limitPolicyService.js`, `models/LimitPolicyVersion.js`, `/api/v1/limit-policies`, interne) : proposer → approuver par une AUTRE personne (`FOUR_EYES_REQUIRED`), rôle `admin` / `superadmin` / `compliance` relu en base ; versions immuables, jamais effacées, une seule active (index unique partiel — à poser par `npm run indexes:apply`). Sans version active : `DEFAULT_LIMITS` du code (table AML historique ; **30 jours = 5 × 24 h, PROVISOIRE**), annoncé `source: "default"`. Cache 30 s par instance.
- **Revérifiés à la réservation (2026-12-23)** : `limitService.assertWithinLimits`, appelé DANS la transaction Mongo, après l'écriture du portefeuille, aux trois sorties d'argent (`initiateInternal`, `initiateExternalTransactions`, `settleCagnotteParticipation`). Avant, vingt envois lancés ensemble passaient tous `checkLimit` et dépassaient n'importe quel plafond. Juge le montant du DEVIS, plus celui envoyé par l'app. Sans transaction Mongo réelle, contrôle avant toute écriture (un refus ne laisse jamais de fonds réservés). Toute nouvelle sortie d'argent doit l'appeler.
- **Nouveau téléphone (2026-12-23)** : `newPhoneLimit.js` (pur). Tant que `User.newPhoneUntil` (écrit par le backend) n'est pas passé, le TOTAL sorti depuis `newPhoneSince`, tous rails, opérations et cagnottes confondus, est plafonné à `NEW_PHONE_SHARE` (10 %, à confirmer par la conformité) du plus petit plafond 24 h de sortie de la devise ; dépôts libres. Refus `LIMIT_NEW_PHONE` ; `GET /limits` rend `newPhone { currency, limit, used, remaining, until }`. Date illisible ⇒ refus. Contrat : `../docs/architecture/sign-in-new-phone.md`.
- Gardes : `test/limits/*.test.js` ; envois simultanés sur une vraie base : `test-concurrency/limits.concurrency.test.js`.

## Code PayNoval au paiement — depuis le 2026-12-24

Contrat et mise en service : [`../docs/architecture/payment-code-and-device-integrity.md`](../docs/architecture/payment-code-and-device-integrity.md). Éteint tant que `PAYMENT_CODE_ENFORCED` ne vaut pas exactement `true`, annoncé au démarrage.

- `services/security/paymentCode.js` (décision pure + lecture) et `knownPayee.js` : refus `428 PAYMENT_CODE_REQUIRED` pour un bénéficiaire nouveau ou un cumul élevé sans code récent. Un code couvre UN paiement, 5 minutes.
- Appelé DANS la transaction Mongo, après la réserve, aux trois sorties d'argent : toute nouvelle sortie doit le faire aussi. Hors transaction Mongo, contrôlé avant toute écriture, sauf rejeu d'un paiement déjà créé.
- **Un seul geste (2026-12-27)** : `x-paynoval-signature-kind: code` ⇒ signature Ed25519 sans invite, acceptée seulement avec un prix bloqué ET un code de moins de 5 minutes donné pour CE paiement (`Device.paymentCodeDigest`, `transactionSignature.js#decideCodeSignature`). `req.sca.paymentDigest` est calculé dans les deux modes : un code lié à un autre paiement ne compte jamais.
- **Devis rendu** : un refus À CONFIRMER (428) consommait le devis avant d'être levé ; le second envoi échouait, et le premier envoi vers un numéro mobile money ne pouvait jamais aboutir. `reopenRefusedQuote` (`transactions/shared/pricing.js`) le rend, après l'annulation de la transaction.
- Une signature d'un appareil bloqué est refusée (`middleware/requireTransactionSignature.js`).
- Gardes : `test/paymentCode.test.js`, `test/pricing/quoteConsumption.test.js`, `test-concurrency/paymentCode.concurrency.test.js`.

## Contrôle de service — depuis le 2026-10-17

Contrat : [`../docs/architecture/service-control.md`](../docs/architecture/service-control.md). Tx-Core est l'**autorité sur l'argent** : il lit l'état écrit par le backend, en lecture seule, sur sa connexion Users (`services/serviceControl/readModels.js` refuse toute écriture), cache 5 s.

- `services/serviceControl/policy.js`, `store.js` et `test/fixtures/serviceControlVectors.js` sont des **copies à l'octet près** du backend (empreintes dans `test/serviceControl/policy.test.js`).
- `middleware/serviceControl.js` : `serviceControlGuard({ phase, describe })` monté route par route (`/initiate` avant l'AML, `/confirm` jugé sur la transaction STOCKÉE, collectes invité, règlements de cagnotte, paiements internes par `kind`, bonus de parrainage). **Jamais** sur les webhooks, le règlement invité, `/cancel`, `/refund`, la reprise, le rejeu — verrouillé par `test/serviceControl/guard.test.js`. Une erreur du garde REFUSE l'argent (503 réessayable, jamais figée par l'idempotence).
- Mesure du drain : `GET /api/v1/internal/service-control/inflight` (nombres seulement).

## Worker auto-cancel

[src/services/transactionAutoCancelService.js](src/services/transactionAutoCancelService.js) démarre dans `bootstrap()` après la connexion DB. Il annule les transactions non confirmées passé `TX_AUTO_CANCEL_AFTER_DAYS`, avec verrou distribué (`autoCancelLockAt` + `autoCancelWorkerId` + TTL) pour supporter plusieurs instances. Désactivable via `TX_AUTO_CANCEL_WORKER=false` ; par défaut un échec de démarrage du worker fait échouer le boot (`TX_AUTO_CANCEL_REQUIRED`). Il est arrêté proprement dans le handler `SIGTERM`/`SIGINT`.

### Limites, arrêt et réglages ajoutés le 2026-12-24

Limiteurs des routes sensibles : `middleware/sharedRateLimit.js` (compte dans Redis, préfixe `rl:tx-core-*`, repli en mémoire). La limite par session (10 par minute sur `/initiate`, `/confirm`, `/cancel`) s'applique aussi aux clients relayés par la passerelle.

Variables **optionnelles**, à ne PAS mettre dans `.env.example` (elles y deviendraient obligatoires) :

| Variable | Défaut | Rôle |
|---|---|---|
| `PUBLIC_COLLECTION_MAX_AMOUNT_<DEVISE>` | par devise, dans le code | plafond du payeur invité |
| `AML_REPORTING_THRESHOLD_CAD` | dans le code | seuil de surveillance du fractionnement |
| `FX_MAX_JUMP_PERCENT` | 15 | saut maximal d'un taux ; au-delà, refus `FX_RATE_ABERRANT` |
| `RECONCILIATION_MAX_SCANNED` | 200000 | documents lus par tour ; au-delà, `truncated` dans le rapport |
| `SHUTDOWN_TIMEOUT_MS` | 25000 | délai d'arrêt maximal |

### Redis — limitation de débit (2026-08-25)

Architecture complète : [`../.claude/context/redis.md`](../.claude/context/redis.md).

- **Ce service est en `express-rate-limit@6`**, où `passOnStoreError` n'existe pas : une erreur du magasin remonte en **500**. Brancher Redis tel quel aurait fait échouer toutes les requêtes de transaction pendant une coupure du cache. `src/services/resilientStore.js` fournit le repli explicitement (bascule mémoire, période de repos, journalisation étranglée) et ne lève jamais.
- **TLS uniquement sur `rediss://`.** Le `{ tls: {} }` inconditionnel d'avant forçait la poignée de main même sur `redis://` : elle échouait, le client ne se connectait jamais, et le service tournait avec un magasin inutilisable — sans repli, puisque `RedisStore` était bel et bien construit. La limitation ne comptait donc plus rien.
- **Un Redis injoignable ou figé ne retient plus une requête (2026-12-30).** Mesuré sur banc : adresse muette au démarrage ⇒ 9,5 s d'attente, Redis figé après connexion ⇒ aucune réponse en 10 s. Trois gardes, dans les trois services : `failFast` ferme la file d'ioredis au premier échec de connexion (`redisStoreSafety.js`), `commandTimeout` de 1 s par commande sur le client partagé, repli en mémoire après 500 ms (`resilientStore.js`). Les clients ABONNÉS gardent leur file ouverte et n'ont pas de délai (`duplicate({ enableOfflineQueue: true, commandTimeout: undefined })`).
- `express-rate-limit@7` apporterait `passOnStoreError`, mais pas la borne de temps : `resilientStore` resterait nécessaire contre un Redis figé.

## Module Cagnotte (refonte du 2026-09-10)

Contrat : [`../docs/architecture/cagnotte-module.md`](../docs/architecture/cagnotte-module.md). Tx-Core est l'autorité de TOUT mouvement de cagnotte ; le backend principal ne fait que projeter.

- **Devis puis règlement** (`controllers/cagnotteSettlementController.js`) : le devis (`CagnotteQuote`, base transactions, TTL `CAGNOTTE_QUOTE_TTL_SECONDS`) lit la devise source sur le `User` et la devise cible sur la position du coffre, et passe par `amlMiddleware` ; le règlement consomme le devis `ACTIVE → USED` DANS la transaction du débit. Aucun montant, taux ni frais n'est accepté d'un appelant ; l'ancien corps `payer/feeCredit` rend 410. `replayOnly: true` rend un règlement existant sans jamais en déclencher un nouveau.
- **Prix** : `services/cagnotte/participationPricing.js` sur le moteur `PricingRule` (`txType` `CAGNOTTE_PARTICIPATION` / `CAGNOTTE_CLOSURE`). Sans règle : 503 `PRICING_UNAVAILABLE`. Même devise ⇒ aucun taux, même si une règle en déclare un. Seed : `npm run seed:cagnotte-pricing` dépose des demandes de changement à APPROUVER (`--apply --requested-by=<staffId>`).
- **Position du coffre** (`CagnotteVaultPosition`, Decimal128, devise immuable, `services/cagnotte/vaultPosition.js`) : crédits (objectif, clôture) et débits (retrait, frais de clôture, remboursement) CONDITIONNELS. Un retrait sans position répond `VAULT_POSITION_MISSING` — rattrapage : `npm run backfill:cagnotte-positions`.
- **Grand livre** : lots construits par `services/ledger/cagnotteLegs.js` (pur, prouvé corridor par corridor dans `test/cagnotteModule.test.js`), posés par `ledgerService.postCagnotteLotEntries`. `CAGNOTTE_VAULT:<CUR>` ne porte que la devise de la cagnotte ; la conversion passe par `system_clearing:FX_CONVERSION:<CUR>`, la marge par `FX_MARGIN_TREASURY`.
- **Trésoreries requises** : `CAGNOTTE_FEES_TREASURY_USER_ID`, `FX_MARGIN_TREASURY_USER_ID` — annoncées au démarrage (`utils/cagnotteReadiness.js`), refus en fermeture sinon.
- Devises activées : `CAGNOTTE_SUPPORTED_CURRENCIES` (défaut XOF, XAF, CAD, USD, EUR, GBP) — la matrice des corridors se dérive de cette liste.

## Conventions et pièges du dépôt

- **Code hérité en commentaire** : retiré le 2026-12-25 (l'ancien code est dans l'historique Git). Ne pas en remettre : des tests lisaient ces blocs et restaient verts quoi qu'il arrive au vrai code.
- **Format de réponse** : succès `{ success: true, ... }` ; erreur produite par [src/middleware/errorHandler.js](src/middleware/errorHandler.js) → `{ success, status, message }` (+ `errors` pour la validation, `stack` hors production). Les erreurs métier se lèvent avec `http-errors` (`createError(409, "…")`), jamais en renvoyant un 200.
- **Deux loggers winston** : [src/logger.js](src/logger.js) (nommé, niveau/fichiers configurables, utilisé par `server.js`) et [src/utils/logger.js](src/utils/logger.js) (minimal, utilisé par `errorHandler` et les modèles). Suivre celui déjà importé dans le fichier édité. **Les deux masquent** (depuis le 2026-10-08) e-mail, téléphone E.164, JWT et carte via `src/utils/logRedaction.js` (copie identique du backend), comme `console.*` (installé dans `src/server.js` et `workers/*`). Journaliser `userId`, jamais `user.email` (`test/logRedaction.test.js`).
- **Code mort connu** : `src/services/balance.js` n'est référencé nulle part et appellerait une factory de modèle comme un modèle (il lèverait au premier appel) — ne pas s'en inspirer ; l'équivalent vivant est `TxWalletBalance` + `ledgerService`.
- **Rate limit — corrigé le 2026-08-19.** Le `sensitiveLimiter` de `routes/transactionsRoutes.js` sautait la limite dès que l'en-tête `x-internal-token` était **présent**, sans comparer sa valeur : `x-internal-token: x` suffisait à lever la limite de 10 requêtes/minute sur `/initiate`, `/confirm` et `/cancel` — donc à autoriser le martèlement des codes de sécurité de confirmation. Il appelle désormais `isValidInternalToken(req)`, exporté par `middleware/internalAuth.js`, qui délègue à [src/utils/internalTokens.js](src/utils/internalTokens.js) : **une seule implémentation** décide si un token interne est valide, en comparaison timing-safe. Couvert par `test/internalTokens.test.js`.
- **Git** : l'historique utilise des messages du type `api paynoval file update vNN---`. Les standards du dépôt (`.claude/docs/coding-standards.md`) demandent des commits conventionnels (`feat(scope): …`) — préférer ces derniers pour les nouveaux commits.
- Ce fichier CLAUDE.md fait foi pour l'architecture réelle de ce dépôt. Les **skills** de `.claude/skills/` (`create-api-skill`, `create-service-skill`, `create-model-skill`, `debug-skill`, `security-review-skill`…) sont opérationnelles et doivent être utilisées pour les tâches correspondantes.
