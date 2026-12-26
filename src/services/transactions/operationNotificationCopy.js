"use strict";

/**
 * ============================================================================
 * NOTIFIER LA PARTIE PAYNOVAL D'UN DÉPÔT, D'UN RETRAIT OU D'UN TRANSFERT
 * EXTERNE — LOGIQUE PURE
 * ============================================================================
 *
 * ── Le défaut (constaté par l'utilisateur, 2026-11-26) ──────────────────────
 *
 * Pour un DÉPÔT ou un RETRAIT, l'utilisateur ne recevait AUCUNE notification,
 * ni push, ni in-app, ni e-mail, à aucune étape. Il croyait être sur un compte
 * de démonstration.
 *
 * `notifyTransactionEvent` chargeait l'expéditeur ET le destinataire et
 * s'arrêtait (« sender or receiver missing ») si l'un des deux manquait. Or une
 * opération externe n'a qu'UNE partie PayNoval :
 *
 *   · retrait ou transfert vers un mobile money ou une carte : `sender: user,
 *     receiver: null` (`handlers/initiateExternalTransactions.js`, volet sortant) ;
 *   · dépôt (encaissement vers PayNoval) : `sender: null, receiver: user`
 *     (même fichier, volet entrant).
 *
 * Étaient donc muets : l'initiation, la mise en traitement, l'annulation, et le
 * RÈGLEMENT (`notifyParties` : confirmé, échoué). Rien ne le signalait au-delà
 * d'un avertissement de journal.
 *
 * ── La règle, celle de Revolut, Wise et N26 ─────────────────────────────────
 *
 * Chaque mouvement d'argent prévient le titulaire PayNoval à chaque étape, avec
 * un libellé JUSTE pour l'opération :
 *
 *   · transfert interne → les deux comptes (inchangé, hors de ce module) ;
 *   · retrait, transfert externe → l'expéditeur seul ;
 *   · dépôt → le destinataire seul : c'est lui le titulaire ;
 *   · aucune partie PayNoval → rien n'est envoyé, et c'est journalisé.
 *
 * ── Ce que ce module ne fait PAS ────────────────────────────────────────────
 *
 * Il ne lit aucune base, ne publie rien, ne choisit aucun canal (c'est le
 * backend qui décide, d'après le catalogue et les préférences) et ne CALCULE
 * aucun montant : il LIT les montants arrêtés à l'initiation, dans le même
 * ordre que le moteur de règlement (`controllers/externalSettlementController`,
 * `resolveGrossSource` / `resolveTargetAmount`). Un montant illisible rend
 * `null`, jamais `0` : la phrase se tait plutôt que d'affirmer « 0 FCFA ».
 *
 * ⚠️ DONNÉES PERSONNELLES (règle B.4 et règle de l'utilisateur du 2026-11-04).
 * Le numéro de mobile money est affiché EN ENTIER (« +225 07 00 49 59 52 ») :
 * c'est le numéro du titulaire, ou celui qu'il a saisi pour son bénéficiaire, et
 * l'utilisateur l'exige partout, reçu compris. Une carte, elle, n'est JAMAIS
 * affichée au-delà de ses quatre derniers chiffres. Ni l'un ni l'autre ne
 * figure dans un TITRE (le journal des notifications du backend conserve les
 * titres), ni dans un journal, ni dans un champ nommé `phone*` sur le bus.
 */

const { readMoneyField, buildSenderFee, buildSenderNet } = require("../../utils/txMoneyFields");
const { operationFamilyOf, INBOUND_FLOWS } = require("../notifications/transactionTypes");
const { MOBILE_MONEY_OPERATOR_CATALOG } = require("../../providers/monerails/monerailsRules");

/** Envois sortants : retrait vers soi OU transfert à un tiers. */
const OUTBOUND_FLOWS = Object.freeze([
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "PAYNOVAL_TO_CARD_PAYOUT",
]);

/** Étape d'un statut Tx-Core. Un statut absent ⇒ `null` (message générique). */
const STAGES = Object.freeze({
  initiated: "pending",
  pending: "pending",
  processing: "pending",
  review_approved: "pending",
  confirmed: "succeeded",
  completed: "succeeded",
  failed: "failed",
  rejected: "failed",
  cancelled: "cancelled",
  canceled: "cancelled",
  expired: "cancelled",
  refunded: "refunded",
  reversed: "refunded",
});

/**
 * Indicatifs reconnus pour la mise en forme — la même liste et la même règle
 * que l'application (`payNoval-master/utils/transactionStatusView.formatPhoneFull`) :
 * le numéro se lit pareil dans la notification et sur l'écran de la transaction.
 */
const PHONE_PREFIXES = Object.freeze(["1", "33", "34", "44", "49", "32", "225", "223", "226"]);

/**
 * Mots posés par défaut à la place d'un nom. Un message ne les montre JAMAIS
 * (2026-12-26 : « vers Destinataire », « Source externe » lus par l'utilisateur).
 */
const PLACEHOLDER_NAMES = Object.freeze(
  new Set([
    "bénéficiaire externe",
    "source externe",
    "destinataire",
    "destinataire paynoval",
    "bénéficiaire",
    "expéditeur",
    "utilisateur paynoval",
    "external source",
    "external recipient",
    "recipient",
    "beneficiary",
    "sender",
  ])
);

/** Vrai nom, ou `""` : ni mot de remplissage, ni adresse e-mail (règle B.4). */
function realNameOf(...values) {
  for (const value of values) {
    const name = String(value ?? "").replace(/\s+/g, " ").trim();
    if (name && !name.includes("@") && !PLACEHOLDER_NAMES.has(name.toLowerCase())) return name;
  }

  return "";
}

/**
 * Libellé commercial d'un opérateur de mobile money, lu dans le catalogue
 * UNIQUE (`monerailsRules`) : les quatorze opérateurs servis, nommés comme dans
 * l'app. Quatre seulement étaient reconnus avant le 2026-12-26, les autres
 * s'affichaient « Mobile Money ». Inconnu ⇒ `null`, jamais deviné.
 */
function operatorNameOf(raw) {
  const key = String(raw || "").toLowerCase().replace(/[^a-z]/g, "");

  if (!key) return null;
  if (Object.hasOwn(MOBILE_MONEY_OPERATOR_CATALOG, key)) return MOBILE_MONEY_OPERATOR_CATALOG[key].name;

  // Anciennes écritures : « orange_money_ci », « mtn_momo », « flooz »…
  if (key.includes("orange")) return MOBILE_MONEY_OPERATOR_CATALOG.orange.name;
  if (key.includes("mtn")) return MOBILE_MONEY_OPERATOR_CATALOG.mtn.name;
  if (key.includes("moov") || key.includes("flooz")) return MOBILE_MONEY_OPERATOR_CATALOG.moov.name;
  if (key.includes("wave")) return MOBILE_MONEY_OPERATOR_CATALOG.wave.name;
  if (key.includes("airtel")) return MOBILE_MONEY_OPERATOR_CATALOG.airtel.name;
  if (key === "freemoney") return MOBILE_MONEY_OPERATOR_CATALOG.free.name;

  return null;
}

/**
 * Numéro complet, mis en forme (« +225 07 00 49 59 52 »). Jamais masqué : voir
 * l'en-tête. Une valeur qui n'est pas un numéro est rendue telle quelle, épurée.
 */
function formatPhoneFull(value) {
  const raw = String(value || "").replace(/[\s.()-]/g, "");
  if (!raw) return "";

  const digits = raw.replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) return String(value).trim();
  if (!raw.startsWith("+")) return digits.replace(/(\d{2})(?=\d)/g, "$1 ");

  const cc = PHONE_PREFIXES.filter((p) => digits.startsWith(p)).sort((a, b) => b.length - a.length)[0];
  if (!cc) return `+${digits}`;

  const national = digits.slice(cc.length);
  const grouped =
    cc === "1"
      ? national.replace(/^(\d{3})(\d{3})(\d+)$/, "$1 $2 $3")
      : national.length % 2
      ? `${national.charAt(0)} ${national.slice(1).replace(/(\d{2})(?=\d)/g, "$1 ")}`
      : national.replace(/(\d{2})(?=\d)/g, "$1 ");

  return `+${cc} ${grouped}`;
}

function flowOf(tx) {
  return String(tx?.flow || "").trim().toUpperCase();
}

const presentId = (value) => String(value ?? "").trim() !== "";

/**
 * Qui notifier ?
 *
 *   · `legacy` — le chemin historique, INCHANGÉ : transfert interne (deux
 *     comptes) et événements adressés à l'expéditeur seul (`claim_locked`) ;
 *   · `holder` — une seule partie PayNoval : `role` dit laquelle ;
 *   · `none`   — aucune partie PayNoval : rien à envoyer, l'appelant journalise.
 *
 * @returns {{mode: 'legacy'|'holder'|'none', role?: 'sender'|'receiver'}}
 */
function resolveNotificationParties({ senderId, receiverId, senderOnly = false } = {}) {
  const hasSender = presentId(senderId);
  const hasReceiver = presentId(receiverId);

  if (senderOnly) return { mode: "legacy" };
  if (hasSender && hasReceiver) return { mode: "legacy" };
  if (hasSender) return { mode: "holder", role: "sender" };
  if (hasReceiver) return { mode: "holder", role: "receiver" };

  return { mode: "none" };
}

/**
 * Opération : `DEPOSIT`, `WITHDRAW`, `TRANSFER` (vers un tiers, externe) ou
 * `null`. Le type DÉCLARÉ fait foi (`Transaction.operationType`, immuable) ;
 * sans lui (historique), un encaissement est un dépôt et un envoi sortant garde
 * le libellé du transfert — il peut être l'un ou l'autre, on ne devine pas.
 */
function operationOf(tx) {
  const family = operationFamilyOf({ operationType: tx?.operationType, flow: tx?.flow });

  if (family === "DEPOSIT") return "DEPOSIT";
  if (family === "WITHDRAWAL") return "WITHDRAW";
  if (OUTBOUND_FLOWS.includes(flowOf(tx))) return "TRANSFER";

  return null;
}

function stageOf(status) {
  return STAGES[String(status || "").trim().toLowerCase()] || null;
}

function railOf(tx) {
  const flow = flowOf(tx);

  if (flow.includes("MOBILEMONEY")) return "mobilemoney";
  if (flow.includes("CARD")) return "card";

  return null;
}

/**
 * L'instrument externe : le portefeuille mobile money ou la carte.
 *
 * Lu là où l'initiation l'a rangé : `externalRecipient` pour un envoi,
 * `externalSource` pour un encaissement, dans `meta` puis `metadata`.
 */
function instrumentOf(tx) {
  const key = INBOUND_FLOWS.includes(flowOf(tx)) ? "externalSource" : "externalRecipient";
  const bag = { ...(tx?.metadata?.[key] || {}), ...(tx?.meta?.[key] || {}) };
  const rail = railOf(tx);

  if (rail === "card") {
    const digits = String(bag.maskedCardNumber || "").replace(/\D/g, "");
    return { rail, last4: digits.length >= 4 ? digits.slice(-4) : null };
  }

  if (rail === "mobilemoney") {
    return {
      rail,
      phone: formatPhoneFull(bag.phoneNumber) || null,
      operatorName: operatorNameOf(bag.operator) || operatorNameOf(tx?.operator) || operatorNameOf(tx?.provider),
    };
  }

  return { rail: null };
}

/**
 * Libellé de l'instrument, dans la langue du titulaire : « Orange Money
 * +225 07 00 49 59 52 », « carte •••• 4242 » / « card •••• 4242 ».
 */
function methodLabel(instrument = {}, lang = "fr") {
  if (instrument.rail === "card") {
    const noun = lang === "en" ? "card" : "carte";
    return instrument.last4 ? `${noun} •••• ${instrument.last4}` : noun;
  }

  if (instrument.rail === "mobilemoney") {
    return [instrument.operatorName || "Mobile Money", instrument.phone].filter(Boolean).join(" ");
  }

  return "";
}

/**
 * Le même instrument dans une phrase française : une carte prend son article
 * (« votre carte •••• 4242 » pour la sienne, « la carte •••• 4242 » pour celle
 * d'un tiers) ; un portefeuille mobile money est un nom propre.
 */
function methodPhraseFr(instrument = {}, operation) {
  const label = methodLabel(instrument, "fr");

  if (instrument.rail !== "card" || !label) return label;

  return `${operation === "TRANSFER" ? "la" : "votre"} ${label}`;
}

/** Nom du bénéficiaire d'un transfert externe, s'il a été saisi. */
function beneficiaryNameOf(tx) {
  const bag = { ...(tx?.metadata?.externalRecipient || {}), ...(tx?.meta?.externalRecipient || {}) };

  return realNameOf(tx?.nameDestinataire, bag.recipientName, bag.cardHolder);
}

/** Bénéficiaire affiché : « Awa Koné · Orange Money +225 07 00 49 59 52 ». */
function beneficiaryDisplay(tx, instrument, lang = "fr") {
  const name = beneficiaryNameOf(tx);
  const label = methodLabel(instrument, lang);

  return [name, label].filter(Boolean).join(" · ");
}

function currencyOf(...values) {
  for (const value of values) {
    const code = String(value || "").trim().toUpperCase();
    if (code) return code;
  }

  return "";
}

/**
 * Les montants de l'opération, LUS et jamais calculés.
 *
 *   · `source` — ce que paie le titulaire : le dépôt réglé depuis l'instrument,
 *     ou le total débité de son solde pour un retrait / transfert (frais compris) ;
 *   · `target` — ce qui arrive : crédité sur le solde (dépôt), reçu sur
 *     l'instrument (retrait, transfert) ;
 *   · `net`, `fee` — montant transféré après frais, et frais, en devise source ;
 *   · `cancellationFee` — prélevé à l'annulation (> 0 seulement).
 */
function moneyOf(tx) {
  const cancellationFee = readMoneyField(tx?.cancellationFee);

  return {
    source: readMoneyField(tx?.money?.source?.amount, tx?.amountSource, tx?.amount),
    sourceCurrency: currencyOf(tx?.senderCurrencySymbol, tx?.currencySource, tx?.money?.source?.currency),
    target: readMoneyField(tx?.money?.target?.amount, tx?.amountTarget, tx?.localAmount),
    targetCurrency: currencyOf(tx?.localCurrencySymbol, tx?.currencyTarget, tx?.money?.target?.currency),
    net: buildSenderNet(tx),
    fee: buildSenderFee(tx),
    cancellationFee: cancellationFee !== null && cancellationFee > 0 ? cancellationFee : null,
  };
}

/**
 * Le montant mis en avant par une notification : ce qui a été CRÉDITÉ pour un
 * dépôt réussi, sinon ce que le titulaire a engagé (dépôt payé, total débité).
 */
function heroOf(operation, stage, money) {
  if (operation === "DEPOSIT" && stage === "succeeded") {
    return { amount: money.target, currency: money.targetCurrency };
  }

  return { amount: money.source, currency: money.sourceCurrency };
}

/** Les fonds réservés ont-ils été rendus (libération ou remboursement) ? */
function fundsReturnedOf(tx) {
  return tx?.reserveReleased === true || Boolean(tx?.reversedAt);
}

/** Date de l'étape : règlement, annulation ou échec ; sinon la création. */
function stageDateOf(tx, stage) {
  const pick =
    (stage === "succeeded" && tx?.confirmedAt) ||
    (stage === "cancelled" && tx?.cancelledAt) ||
    (stage === "failed" && tx?.failure?.failedAt) ||
    (stage === "refunded" && tx?.reversedAt) ||
    tx?.updatedAt ||
    tx?.createdAt ||
    null;

  const date = pick instanceof Date ? pick : pick ? new Date(pick) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Titre et message FRANÇAIS de la notification du titulaire. L'anglais est
 * rédigé par le backend (`builtinTemplates.js`), d'après le type et l'étape.
 *
 * @param {object} p
 * @param {'DEPOSIT'|'WITHDRAW'|'TRANSFER'|null} p.operation
 * @param {string}  p.status
 * @param {string}  p.amountText       montant mis en avant, déjà formaté ('' si illisible)
 * @param {string}  p.method           instrument dans la phrase (« Orange Money +225 … »)
 * @param {string}  [p.beneficiary]    transfert : « Awa Koné · Orange Money +225 … »
 * @param {string}  [p.reference]
 * @param {boolean} [p.fundsReturned]  retrait / transfert : réserve rendue
 * @param {boolean} [p.balanceCredited] dépôt : solde crédité
 * @param {string}  [p.cancellationFeeText]
 * @param {string}  [p.recipientName]  transfert : nom seul de la personne (« Awa Koné »)
 * @param {boolean} [p.awaitingClaim]  transfert : la personne doit accepter par le lien SMS
 * @returns {{type: string, title: string, message: string}}
 */
function buildHolderMessage({
  operation,
  status,
  amountText = "",
  method = "",
  beneficiary = "",
  reference = "",
  fundsReturned = false,
  balanceCredited = false,
  cancellationFeeText = "",
  recipientName = "",
  awaitingClaim = false,
} = {}) {
  const type = `transaction_${status}`;
  const stage = stageOf(status);
  const ref = reference ? ` Référence : ${reference}.` : "";
  const returned = fundsReturned ? " : vos fonds sont restitués sur votre solde" : "";
  const cancelFee = cancellationFeeText ? ` Frais d'annulation : ${cancellationFeeText}.` : "";
  const of = amountText ? ` de ${amountText}` : "";

  if (operation === "DEPOSIT") {
    const from = method ? ` depuis ${method}` : "";
    const notCredited = balanceCredited ? "" : " Votre solde n'a pas été crédité.";

    if (stage === "pending") {
      return { type, title: "Dépôt en cours", message: `Votre dépôt${of}${from} est en cours de traitement.${ref}` };
    }

    if (stage === "succeeded") {
      return {
        type,
        title: "Dépôt réussi",
        message: amountText
          ? `${amountText} ajoutés à votre solde${from}.${ref}`
          : `Votre dépôt${from} a été ajouté à votre solde.${ref}`,
      };
    }

    if (stage === "failed") {
      return { type, title: "Dépôt échoué", message: `Votre dépôt${of}${from} n'a pas abouti.${notCredited}${ref}` };
    }

    if (stage === "cancelled") {
      return { type, title: "Dépôt annulé", message: `Votre dépôt${of}${from} a été annulé.${notCredited}${ref}` };
    }
  }

  if (operation === "WITHDRAW") {
    const to = method ? ` vers ${method}` : "";

    if (stage === "pending") {
      return { type, title: "Retrait en cours", message: `Votre retrait${of}${to} est en cours de traitement.${ref}` };
    }

    if (stage === "succeeded") {
      return { type, title: "Retrait effectué", message: `Votre retrait${of}${to} a été effectué.${ref}` };
    }

    if (stage === "failed") {
      return { type, title: "Retrait échoué", message: `Votre retrait${of}${to} n'a pas abouti${returned}.${ref}` };
    }

    if (stage === "cancelled") {
      return { type, title: "Retrait annulé", message: `Votre retrait${of}${to} a été annulé${returned}.${cancelFee}${ref}` };
    }

    if (stage === "refunded") {
      return { type, title: "Retrait remboursé", message: `Votre retrait${of}${to} a été remboursé${returned}.${ref}` };
    }
  }

  if (operation === "TRANSFER") {
    const to = beneficiary || method ? ` vers ${beneficiary || method}` : "";

    /**
     * AU FUTUR (2026-12-26) : cette notification est écrite AVANT l'envoi du SMS
     * (`sendLinkAfterCommit`). « a reçu un lien » était faux quand il échouait.
     */
    const claim = !awaitingClaim
      ? ""
      : recipientName
      ? ` ${recipientName} va recevoir un lien par SMS pour accepter l'argent.`
      : " Un lien va être envoyé par SMS pour accepter l'argent.";

    if (String(status) === "review_approved") {
      return { type, title: "Transfert validé", message: `Votre transfert${of}${to} est validé et reprend son cours.${claim}${ref}` };
    }

    if (String(status) === "initiated") {
      return { type, title: "Transfert initié", message: `Votre transfert${of}${to} a été initié.${claim}${ref}` };
    }

    if (stage === "pending") {
      return { type, title: "Transfert en cours", message: `Votre transfert${of}${to} est en cours de traitement.${ref}` };
    }

    if (stage === "succeeded") {
      return { type, title: "Transfert effectué", message: `Votre transfert${of}${to} a été effectué.${ref}` };
    }

    if (stage === "failed") {
      return { type, title: "Transfert échoué", message: `Votre transfert${of}${to} n'a pas abouti${returned}.${ref}` };
    }

    if (stage === "cancelled") {
      return { type, title: "Transfert annulé", message: `Votre transfert${of}${to} a été annulé${returned}.${cancelFee}${ref}` };
    }

    if (stage === "refunded") {
      return { type, title: "Transfert remboursé", message: `Votre transfert${of}${to} a été remboursé${returned}.${ref}` };
    }
  }

  /** Opération ou étape inconnue : le message générique d'avant, jamais rien. */
  return {
    type,
    title: "Mise à jour transaction",
    message: `Votre transaction ${reference} a changé de statut: ${status}.`,
  };
}

module.exports = {
  OUTBOUND_FLOWS,
  PHONE_PREFIXES,
  STAGES,
  beneficiaryDisplay,
  beneficiaryNameOf,
  buildHolderMessage,
  formatPhoneFull,
  fundsReturnedOf,
  heroOf,
  instrumentOf,
  methodLabel,
  methodPhraseFr,
  moneyOf,
  operationOf,
  operatorNameOf,
  railOf,
  realNameOf,
  resolveNotificationParties,
  stageDateOf,
  stageOf,
};
