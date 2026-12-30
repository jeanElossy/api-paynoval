"use strict";

/**
 * QUESTION SECRÈTE D'UN TRANSFERT : UNE RÉPONSE QUI PROTÈGE (2026-12-30).
 *
 * Elle est là contre le vol du téléphone du destinataire. Dix essais au total : « 1234 »,
 * « oui » ou le prénom affiché sur le virement tombaient donc tout de suite. L'app refusait
 * seulement une réponse écrite dans la question, et le serveur ne vérifiait rien.
 *
 * Mêmes règles et mêmes exemples dans l'app (`utils/secretAnswer.js`). Seule différence : le
 * serveur connaît aussi le numéro et l'e-mail complets du destinataire, que l'app n'a pas.
 */

const createError = require("http-errors");

const QUESTION_MIN = 3;
const ANSWER_MIN = 3;
const NUMERIC_ANSWER_MIN = 4;
const KNOWN_WORD_MIN = 3;

const ASCENDING = "01234567890123456789";
const DESCENDING = "98765432109876543210";

const COMMON = new Set(
  ("oui non yes test code secret reponse answer question motdepasse password azerty qwerty abc abcd " +
    "paynoval argent money transfert transfer bonjour salut hello merci thanks amour love")
    .split(" ")
);

const fold = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Lettres et chiffres seulement : « 1-2-3-4 » vaut « 1234 ». */
const compact = (value) => fold(value).replace(/[^\p{L}\p{N}]/gu, "");

/** Ce qu'un voleur lit déjà sur le virement ou le téléphone : noms, e-mails, numéros. */
function isKnown(answer, known) {
  const digits = /^\d+$/.test(answer) ? answer : null;
  return (known || []).filter(Boolean).some((value) => {
    const text = fold(value);
    if (compact(text) === answer) return true;
    if (digits && digits.length >= 6 && text.replace(/\D/g, "").endsWith(digits)) return true;
    return text
      .split("@")[0]
      .split(/[^\p{L}\p{N}]+/u)
      .some((word) => word.length >= KNOWN_WORD_MIN && word === answer);
  });
}

/** Signes que Tx-Core retire avant d'enregistrer (`shared/helpers.js#sanitize`). */
const stored = (value) => String(value ?? "").replace(/[<>\\/{};]/g, "").trim();

/** @returns {null|"tooShort"|"inQuestion"|"tooSimple"|"known"} */
function weakAnswer({ question: asked, answer: given, known = [] }) {
  const question = stored(asked);
  const answer = stored(given);
  if (answer.length < ANSWER_MIN) return "tooShort";
  if (fold(question).includes(fold(answer))) return "inQuestion";
  const text = compact(answer);
  if (!text || /^(.)\1*$/u.test(text) || COMMON.has(text)) return "tooSimple";
  if (/^\d+$/.test(text) && (text.length < NUMERIC_ANSWER_MIN || ASCENDING.includes(text) || DESCENDING.includes(text))) return "tooSimple";
  return isKnown(text, known) ? "known" : null;
}

const MESSAGES = Object.freeze({
  tooShort: `La réponse secrète doit compter au moins ${ANSWER_MIN} caractères.`,
  inQuestion: "La réponse secrète figure dans la question : choisissez-en une autre.",
  tooSimple: "La réponse secrète est trop facile à deviner : choisissez-en une autre.",
  known: "La réponse secrète ne doit pas être un nom, un e-mail ou un numéro visible sur le transfert.",
});

/** Refuse le transfert AVANT tout mouvement d'argent. */
function assertSecretQuestion({ question, answer, known }) {
  if (fold(question).length < QUESTION_MIN) {
    throw createError(400, "La question secrète est trop courte.", { code: "SECURITY_QUESTION_INVALID" });
  }
  const reason = weakAnswer({ question, answer, known });
  if (reason) throw createError(400, MESSAGES[reason], { code: "SECURITY_ANSWER_WEAK", reason });
}

/** Noms, e-mails et numéros des deux personnes. */
const visibleFacts = (...people) =>
  people.filter(Boolean).flatMap((p) => [p.fullName, p.name, p.firstName, p.lastName, p.email, p.phone, p.phoneNumber]).filter(Boolean);

module.exports = { ANSWER_MIN, assertSecretQuestion, visibleFacts, weakAnswer };
