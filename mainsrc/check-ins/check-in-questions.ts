/**
 * CHECKIN-KEPT-BE: a coach's own questions in the check-in of a package, and the answers to them. No database here.
 *
 * What is asked stands on the card of the chat message, as it was when the message went out:
 *   snapshot { title, note, ask: ['mood', ...], own: [{ id, kind, text }] }
 * What was answered stands in CheckIn.answers of the day it was answered on (null = nothing was asked):
 *   { asks: [{ id: <message>, piece, at, own: [{ id, kind, text, value }] }] }
 * text and kind are copied from the card, so a question the coach changes later leaves a given answer as it was
 * asked. No reader that writes to a model takes these fields.
 */
import type { Prisma } from '@prisma/client';

/** What the app asks every day, and what a card without `ask` asks. */
export const DAILY_ASKS = ['mood', 'energy', 'sleep', 'note'] as const;
export const QUESTION_KINDS = ['words', 'scale', 'yes_no', 'number'] as const;
export const MAX_OWN_QUESTIONS = 10;
export const MAX_QUESTION_ID = 64;
const MAX_WORDS = 1_000;
const MAX_NUMBER = 100_000;
/** What Postgres cannot keep in JSON: a zero character, and half of a pair. */
const NOT_KEPT = /[\0\p{Cs}]/u;

export type DailyAsk = (typeof DAILY_ASKS)[number];
export type QuestionKind = (typeof QUESTION_KINDS)[number];
export type AnswerValue = string | number | boolean | null;
export type OwnQuestion = { id: string; kind: QuestionKind; text: string };
export type OwnAnswer = OwnQuestion & { value: AnswerValue };
export type SentAnswer = { id: string; value?: unknown };
export type KeptAsk = { id: string; piece: string; at: string; own: OwnAnswer[] };
/** The check-in of a package as its card asks it. */
export type CardAsk = { piece: string; ask: DailyAsk[]; own: OwnQuestion[] };

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? { ...value } : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** `value` as it is kept for a question of this kind; undefined when it does not fit. Null is "no answer". */
function fitting(kind: QuestionKind, value: unknown): AnswerValue | undefined {
  if (value === null) return null;
  if (kind === 'yes_no') return typeof value === 'boolean' ? value : undefined;
  if (kind === 'words') {
    const words = typeof value === 'string' ? value.trim() : '';
    return words && words.length <= MAX_WORDS && !NOT_KEPT.test(words) ? words : undefined;
  }
  if (typeof value !== 'number') return undefined;
  const fits =
    kind === 'scale'
      ? Number.isInteger(value) && value >= 1 && value <= 5
      : Math.abs(value) <= MAX_NUMBER && Math.round(value * 100) / 100 === value;
  return fits ? value : undefined;
}

/** The id of the first answer that cannot be kept: no such question, the same one twice, or a value of another kind. */
export function misfit(own: readonly OwnQuestion[], sent: readonly SentAnswer[]): string | null {
  const open = new Map(own.map((question) => [question.id, question.kind]));
  for (const { id, value } of sent) {
    const kind = open.get(id);
    if (!kind || fitting(kind, value) === undefined) return id;
    open.delete(id);
  }
  return null;
}

/** Every question of the card with its answer: the one sent now, else the one that stands, else null. */
export function answered(
  own: readonly OwnQuestion[],
  sent: readonly SentAnswer[],
  standing: readonly OwnAnswer[] = [],
): OwnAnswer[] {
  const values = new Map<string, unknown>([...standing, ...sent].map((a) => [a.id, a.value]));
  return own.map((question) => ({
    ...question,
    value: fitting(question.kind, values.get(question.id)) ?? null,
  }));
}

function ownQuestion(value: unknown): OwnQuestion[] {
  const { id, kind, text } = fields(value);
  const known = QUESTION_KINDS.find((k) => k === kind);
  if (!known || typeof id !== 'string' || typeof text !== 'string' || !id || !text) return [];
  return id.length <= MAX_QUESTION_ID ? [{ id, kind: known, text }] : [];
}

/**
 * What a chat message asks, or null when it is no check-in of a package: only its card says so, by the kind and the
 * id of the piece. A message to many clients carries none (broadcasts/cards.service.ts). A question of a kind this
 * server does not know is left out.
 */
export function readCard(
  card: { card_type: string; ref_id: string | null; snapshot: unknown } | null,
): CardAsk | null {
  if (card?.card_type !== 'check_in' || !card.ref_id) return null;
  const { ask, own } = fields(card.snapshot);
  const questions = list(own).flatMap(ownQuestion);
  return {
    piece: card.ref_id,
    ask: DAILY_ASKS.filter((name) => !Array.isArray(ask) || ask.includes(name)),
    own: questions
      .filter((q, i) => questions.findIndex((first) => first.id === q.id) === i)
      .slice(0, MAX_OWN_QUESTIONS),
  };
}

const isKept = (value: unknown): value is KeptAsk => {
  const { id, own } = fields(value);
  return typeof id === 'string' && Array.isArray(own);
};

/** The check-ins of packages a day holds the answers of. */
export const keptAsks = (answers: unknown): KeptAsk[] => list(fields(answers).asks).filter(isKept);

/** CHECKIN-SAFE-BE: every answer a client gave in words that day. For a safety check alone, never for a model or a log. */
export const wordsIn = (answers: unknown): string[] =>
  keptAsks(answers)
    .flatMap(({ own }) => own.map((answer) => fields(answer).value))
    .filter((value) => typeof value === 'string');

/**
 * CHECKIN-ASKS-BE: when the own answers of a day were given, one moment for each check-in that has one. It changes
 * with every answer that is given, changed or taken back, and says nothing of what they are.
 */
export const givenAt = (answers: unknown): string[] =>
  keptAsks(answers).flatMap(({ at, own }) =>
    own.some((a) => (fields(a).value ?? null) !== null) ? [at] : [],
  );

/** The rows that hold the answers to this message. */
export const holding = (messageId: string): Prisma.CheckInWhereInput => ({
  answers: { path: ['asks'], array_contains: [{ id: messageId }] },
});
