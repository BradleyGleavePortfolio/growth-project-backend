/**
 * CHECKIN-ASKS-BE: what the coach has a check-in of a package ask, `check_in` in the piece's cadence_payload:
 *   { ask: some of the four of every day, own: [{ id, kind, text }], when_done?: 'send' }
 * Left out, it asks the four and is left out on a day the client has checked in already. It is copied into the card
 * when the message is written, so what a client was asked stays as it was. The kinds of question and how a card is
 * read stand in ../check-ins/check-in-questions.ts.
 */
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import {
  DAILY_ASKS,
  MAX_OWN_QUESTIONS,
  type OwnQuestion,
  QUESTION_KINDS,
} from '../check-ins/check-in-questions';
import { isCheckIn } from './drip-fire-at';
import { refuseWords } from './message-words';

const MAX_TEXT = 200;
/** Line breaks and other characters nobody sees, and half of an emoji. */
const NOT_ONE_LINE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const noneTwice = (all: readonly unknown[]) => new Set(all).size === all.length;
const LINE = `A question is one line of 1 to ${MAX_TEXT} letters.`;

const Question = z
  .object({
    /** As the server gave it. A new question has none yet. */
    id: z
      .string()
      .regex(/^[A-Za-z0-9]{8}$/, 'A question has an id that is not known.')
      .optional(),
    kind: z.enum(QUESTION_KINDS),
    text: z
      .string()
      .trim()
      .min(1, LINE)
      .max(MAX_TEXT, LINE)
      .refine((text) => !NOT_ONE_LINE.test(text), LINE),
  })
  .strict();

/** `check_in` as it is saved: `ask` in one order, and an id for every question. */
export const CheckInAsks = z
  .object({
    ask: z
      .array(z.enum(DAILY_ASKS))
      .refine(noneTwice, 'Each thing can be asked once.')
      .transform((ask) => DAILY_ASKS.filter((name) => ask.includes(name))),
    own: z
      .array(Question)
      .max(MAX_OWN_QUESTIONS, `A check-in has at most ${MAX_OWN_QUESTIONS} questions of your own.`)
      .refine(
        (own) => noneTwice(own.flatMap(({ id }) => id ?? [])),
        'Two questions have the same id.',
      )
      .transform((own) =>
        own.map(
          ({ id = randomUUID().slice(0, 8), kind, text }): OwnQuestion => ({
            id,
            kind,
            text,
          }),
        ),
      ),
    when_done: z.literal('send').optional(),
  })
  .strict()
  .optional();

const checkInOf = (cadence_payload: unknown) =>
  (cadence_payload as { check_in?: z.infer<typeof CheckInAsks> } | null | undefined)?.check_in;

/** Refuses, before anything is saved, questions on another piece, a check-in that asks nothing, a word in brackets. */
export function assertAsks(
  piece: { asset_type: string; asset_id: string },
  cadence_payload: unknown,
): void {
  const asks = checkInOf(cadence_payload);
  if (!asks) return;
  if (!isCheckIn(piece)) {
    throw new BadRequestException({
      error: 'CADENCE_INVALID',
      message: 'Only a check-in asks questions.',
    });
  }
  if (asks.ask.length + asks.own.length === 0) {
    throw new BadRequestException({
      error: 'CHECK_IN_ASKS_NOTHING',
      code: 'CHECK_IN_ASKS_NOTHING',
      message: 'Pick at least one question, or write your own.',
    });
  }
  asks.own.forEach(({ text }) => refuseWords(text));
}

/** What the card of the message says is asked; nothing when the coach picked nothing: the four of today. */
export function asksOnCard(cadence_payload: unknown) {
  const asks = checkInOf(cadence_payload);
  return asks ? { ask: asks.ask, own: asks.own } : {};
}

/** The coach chose that it goes out also when the client has checked in that day. */
export const sendsAnyway = (cadence_payload: unknown): boolean =>
  checkInOf(cadence_payload)?.when_done === 'send';
