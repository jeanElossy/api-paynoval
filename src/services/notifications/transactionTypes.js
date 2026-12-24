'use strict';

/**
 * STATUT DE TRANSACTION + RÔLE → TYPE DU CATALOGUE — LOGIQUE PURE
 * -----------------------------------------------------------------------------
 * ⚠️ CE FICHIER EXISTE EN DEUX EXEMPLAIRES IDENTIQUES, DANS DEUX DÉPÔTS :
 *
 *     paynoval-backend/services/notifications/transactionTypes.js   (celui-ci)
 *     api-paynoval/src/services/notifications/transactionTypes.js
 *
 * Même situation que `services/rateLimitStore.js` : deux dépôts séparés, aucun
 * paquet commun. La duplication est assumée, mais elle a une règle — **toute
 * modification doit être portée dans les deux, dans le même commit.** Une
 * divergence ici ne lève aucune erreur : elle produit deux services qui ne
 * s'accordent plus sur le type d'une même transaction, donc deux préférences
 * différentes appliquées au même fait.
 *
 * Tx-Core s'en sert pour DÉCLARER le type ; le backend pour VÉRIFIER ce qu'il
 * reçoit et pour rattraper les événements de l'ancien format restés sur le bus.
 *
 * ── POURQUOI TROIS STATUTS PARTAGENT UN TYPE ────────────────────────────────
 *
 * `initiated`, `processing` et `confirmed` donnent tous `TRANSACTION_SENT` pour
 * l'expéditeur. Ce n'est pas un raccourci : le TYPE porte la préférence, la
 * priorité et les canaux, pas le contenu. Quelqu'un qui coupe « argent envoyé »
 * veut couper les trois étapes du même envoi — pas seulement la dernière. Le
 * libellé exact de l'étape vit dans le titre et le corps, que le producteur
 * fournit, et la clé d'idempotence inclut le statut : les trois étapes ne se
 * dédoublonnent donc pas entre elles.
 *
 * C'est la granularité de Wise (« Your transfer is on its way » / « has
 * arrived », un seul réglage) et de Revolut (« Payments », un seul réglage).
 */

/** Rôles connus. Tout le reste est traité comme `sender` — voir plus bas. */
const ROLES = Object.freeze(['sender', 'receiver']);

/**
 * Statuts émis par Tx-Core, relevés dans les appelants de
 * `notifyTransactionEvent` (initiateInternal, initiateExternalTransactions ×2,
 * confirmTransaction ×3, cancelTransaction, cancellation.service,
 * transactionAutoCancelService) et par `notifyParties` (règlements externes).
 */
const STATUS_TYPES = Object.freeze({
  initiated: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  processing: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  confirmed: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  completed: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },

  cancelled: { sender: 'TRANSACTION_CANCELLED', receiver: 'TRANSACTION_CANCELLED' },
  canceled: { sender: 'TRANSACTION_CANCELLED', receiver: 'TRANSACTION_CANCELLED' },
  expired: { sender: 'TRANSACTION_CANCELLED', receiver: 'TRANSACTION_CANCELLED' },

  failed: { sender: 'TRANSACTION_FAILED', receiver: 'TRANSACTION_FAILED' },
  rejected: { sender: 'TRANSACTION_FAILED', receiver: 'TRANSACTION_FAILED' },

  refunded: { sender: 'TRANSACTION_REFUND', receiver: 'TRANSACTION_REFUND' },
  reversed: { sender: 'TRANSACTION_REFUND', receiver: 'TRANSACTION_REFUND' },

  /**
   * BLOCAGES APRÈS TROP D'ESSAIS FAUX (déclarés le 2026-12-13) — adressés à
   * l'EXPÉDITEUR seul : `locked` (transfert interne, réponse de sécurité fausse
   * trop de fois) et `claim_locked` (lien de réclamation d'un transfert vers un
   * mobile money ou une carte). Ils n'étaient pas déclarés : chaque émission
   * journalisait « statut non déclaré » et partait avec le type de repli. Type
   * du transfert envoyé (celui du repli, inchangé) : il ouvre la TRANSACTION,
   * où se trouve l'action utile — l'annuler, les fonds étant toujours réservés.
   */
  locked: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  claim_locked: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  claim_rejected: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
  /* Vérification terminée (2026-12-24) : le virement reprend, le destinataire l'apprend. */
  review_approved: { sender: 'TRANSACTION_SENT', receiver: 'TRANSACTION_RECEIVED' },
});

/**
 * ═══ DÉPÔT ET RETRAIT : UNE FAMILLE DE TYPES PAR OPÉRATION (2026-12-12) ═════
 *
 * Un dépôt ou un retrait n'a qu'UNE partie PayNoval : le titulaire. Les
 * annoncer avec `TRANSACTION_SENT` / `TRANSACTION_RECEIVED` faisait d'un dépôt
 * « de l'argent reçu d'un tiers » et d'un retrait « un transfert envoyé » : même
 * préférence, mêmes canaux, même gabarit d'e-mail que pour un virement entre
 * deux comptes. C'est la granularité de Stripe (`payout.paid`,
 * `charge.succeeded`…), de Wise et de Revolut : un type par opération ET par
 * issue, chacun avec son libellé, ses canaux et son reçu.
 *
 * Les clés de préférence restent celles déjà affichées dans l'application
 * (« Dépôts », « Retraits », « Transactions échouées », « Transactions
 * annulées ») : elles gouvernaient jusqu'ici des types qu'aucun producteur
 * n'émettait.
 *
 * Le transfert vers un tiers (mobile money ou carte) n'est PAS ici : c'est un
 * transfert envoyé, il garde les types du transfert (table ci-dessus), ses
 * préférences et ses gabarits. Le transfert interne aussi.
 *
 * Un statut absent de la famille retombe sur la table générique : il est alors
 * signalé comme aujourd'hui, jamais perdu.
 */
const OPERATION_STATUS_TYPES = Object.freeze({
  DEPOSIT: Object.freeze({
    initiated: 'DEPOSIT_PENDING',
    pending: 'DEPOSIT_PENDING',
    processing: 'DEPOSIT_PENDING',
    confirmed: 'DEPOSIT_SUCCEEDED',
    completed: 'DEPOSIT_SUCCEEDED',
    failed: 'DEPOSIT_FAILED',
    rejected: 'DEPOSIT_FAILED',
    cancelled: 'DEPOSIT_CANCELLED',
    canceled: 'DEPOSIT_CANCELLED',
    expired: 'DEPOSIT_CANCELLED',
  }),
  WITHDRAWAL: Object.freeze({
    initiated: 'WITHDRAWAL_PENDING',
    review_approved: 'WITHDRAWAL_PENDING',
    pending: 'WITHDRAWAL_PENDING',
    processing: 'WITHDRAWAL_PENDING',
    confirmed: 'WITHDRAWAL_SUCCEEDED',
    completed: 'WITHDRAWAL_SUCCEEDED',
    failed: 'WITHDRAWAL_FAILED',
    rejected: 'WITHDRAWAL_FAILED',
    // Annulé ou remboursé : dans les deux cas, l'argent revient sur le solde.
    cancelled: 'WITHDRAWAL_CANCELLED',
    canceled: 'WITHDRAWAL_CANCELLED',
    expired: 'WITHDRAWAL_CANCELLED',
    refunded: 'WITHDRAWAL_CANCELLED',
    reversed: 'WITHDRAWAL_CANCELLED',
  }),
});

/** Encaissements entrants : un dépôt, même sans `operationType` (historique). */
const INBOUND_FLOWS = Object.freeze([
  'MOBILEMONEY_COLLECTION_TO_PAYNOVAL',
  'CARD_TOPUP_TO_PAYNOVAL',
]);

/**
 * Famille d'une opération : `DEPOSIT`, `WITHDRAWAL`, ou `null` (transfert,
 * interne ou externe — il garde les types du transfert).
 *
 * `operationType` est DÉCLARÉ à l'initiation et immuable (Tx-Core,
 * `Transaction.operationType`). Sans lui (transactions antérieures au
 * 2026-10-17), un encaissement entrant reste un dépôt ; un envoi sortant, lui,
 * peut être un retrait OU un transfert et rien ne permet de trancher : il garde
 * les types du transfert, comme avant.
 *
 * @param {object} params
 * @param {string} [params.operationType] `DEPOSIT` | `WITHDRAW` | `TRANSFER`
 * @param {string} [params.flow]          `Transaction.flow`
 * @returns {'DEPOSIT'|'WITHDRAWAL'|null}
 */
function operationFamilyOf({ operationType, flow } = {}) {
  const declared = String(operationType || '').trim().toUpperCase();

  if (declared === 'DEPOSIT') return 'DEPOSIT';
  if (declared === 'WITHDRAW') return 'WITHDRAWAL';
  if (declared) return null;

  return INBOUND_FLOWS.includes(String(flow || '').trim().toUpperCase()) ? 'DEPOSIT' : null;
}

/**
 * Anciens noms de type portés par les événements déjà sur le bus
 * (`transaction_confirmed`, `transaction_initiated`…).
 *
 * ⚠️ CETTE TABLE N'EST PAS DÉCORATIVE — C'EST LA COMPATIBILITÉ DE DÉPLOIEMENT.
 *
 * Les deux services ne se déploient pas à la même seconde. Pendant la bascule,
 * le backend reçoit des événements produits par l'ANCIEN Tx-Core, qui n'annonce
 * qu'un `transaction_<statut>`. Sans cette table, ces événements seraient
 * refusés en `UNKNOWN_TYPE` : notification jamais affichée, et un 4xx que le
 * consommateur marque « refus définitif ». Un déploiement en deux temps aurait
 * donc perdu, définitivement, toutes les notifications en vol.
 */
const LEGACY_PREFIX = 'transaction_';

/**
 * Normalise un rôle.
 *
 * Un rôle absent ou inconnu vaut `sender`. C'est le choix le moins mauvais :
 * l'expéditeur est celui qui a DÉCLENCHÉ l'opération, donc celui pour qui une
 * notification inattendue est la moins déroutante. Lever ici ferait perdre la
 * notification pour une métadonnée manquante.
 */
function normalizeRole(role) {
  const value = String(role || '').trim().toLowerCase();
  return ROLES.includes(value) ? value : 'sender';
}

function normalizeStatus(status) {
  return String(status || '').trim().toLowerCase();
}

/**
 * Type de catalogue pour un (statut, rôle).
 *
 * @param {object} params
 * @param {string} params.status  statut Tx-Core (`confirmed`, `cancelled`…)
 * @param {string} [params.role]  `sender` | `receiver`
 * @param {string} [params.operationType] `Transaction.operationType` — un
 *        dépôt ou un retrait a sa propre famille de types (voir plus haut)
 * @param {string} [params.flow]  `Transaction.flow`
 * @returns {{type: string, matched: boolean}}
 *          `matched: false` ⇒ statut absent de la table. L'appelant DOIT le
 *          journaliser avec le statut reçu : c'est le seul signal qu'un nouveau
 *          statut a été introduit sans être déclaré ici.
 */
function resolveTransactionType({ status, role, operationType, flow } = {}) {
  const key = normalizeStatus(status);
  const side = normalizeRole(role);

  const family = operationFamilyOf({ operationType, flow });
  const ofFamily = family ? OPERATION_STATUS_TYPES[family][key] : null;

  if (ofFamily) return { type: ofFamily, matched: true };

  const entry = STATUS_TYPES[key];

  if (entry && entry[side]) return { type: entry[side], matched: true };

  /**
   * Statut inconnu : on notifie quand même, avec le type de la famille.
   *
   * Un statut non déclaré ne doit pas faire disparaître la notification — un
   * utilisateur privé de l'information « votre transfert a changé d'état » est
   * un défaut plus grave qu'un type approximatif. Le titre et le corps, eux,
   * portent le statut réel : l'utilisateur lit la bonne information.
   */
  return {
    type: side === 'receiver' ? 'TRANSACTION_RECEIVED' : 'TRANSACTION_SENT',
    matched: false,
  };
}

/**
 * Traduit un ancien nom (`transaction_confirmed`) en type de catalogue.
 *
 * @param {object} params
 * @param {string} params.legacyType  `transaction_<statut>`
 * @param {string} [params.role]
 * @returns {{type: string, matched: boolean}|null} `null` si ce n'est pas un
 *          nom transactionnel hérité — l'appelant doit alors chercher ailleurs.
 */
function resolveLegacyTransactionType({ legacyType, role } = {}) {
  const value = String(legacyType || '').trim().toLowerCase();

  if (!value.startsWith(LEGACY_PREFIX)) return null;

  return resolveTransactionType({
    status: value.slice(LEGACY_PREFIX.length),
    role,
  });
}

/** Statuts déclarés. Sert aux tests et aux messages de diagnostic. */
const KNOWN_STATUSES = Object.freeze(Object.keys(STATUS_TYPES));

module.exports = {
  INBOUND_FLOWS,
  KNOWN_STATUSES,
  LEGACY_PREFIX,
  OPERATION_STATUS_TYPES,
  ROLES,
  STATUS_TYPES,
  normalizeRole,
  normalizeStatus,
  operationFamilyOf,
  resolveLegacyTransactionType,
  resolveTransactionType,
};
