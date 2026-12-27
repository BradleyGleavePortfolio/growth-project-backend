// PACKAGE-WORDS-BE: the client's first name in a message of a package. A coach writes it in brackets; it is
// kept as {first_name} and becomes the name when the message is sent.
import { BadRequestException } from '@nestjs/common';
import { realNameOrEmpty } from '../common/person-name';
import { firstNameOf } from '../engagement/welcome-template';

/** {any word}, {{any word}} or [any word]. The look behind keeps a long row of brackets quick to read. */
const BRACKETS = /(?<!\{)\{+([^{}]*)\}+|\[([^[\]{}]*)\]/g;
const KEPT = '{first_name}';
/** The ways a coach writes it, in any letter case, with a space, a line, a dash or nothing between the words. */
const FIRST_NAME = new Set(['firstname', 'name', 'clientname', 'clientfirstname']);

/** The word in a pair of brackets, without what stands between its parts. */
const bareOf = (word = '') => word.replace(/[\s_-]/g, '').toLowerCase();

/** `text` with the first name kept one way. `other` answers for any other word in curly brackets. */
function keepOneWay(text: string, other: (typed: string, word: string) => string): string {
  return text.replace(BRACKETS, (typed, curly?: string, square?: string) => {
    const word = bareOf(curly ?? square);
    if (FIRST_NAME.has(word)) return KEPT;
    return curly === undefined || !word ? typed : other(typed, `{${curly}}`);
  });
}

function cannotFill(word: string): never {
  throw new BadRequestException({
    error: 'MESSAGE_WORD_UNKNOWN',
    code: 'MESSAGE_WORD_UNKNOWN',
    word,
    message: `${word} cannot be filled in. Write {first name} for the client's name, or take the brackets out.`,
  });
}

/** What is saved for a text a coach typed. A word nobody can fill in is refused, so nothing is saved. */
export function wordsToKeep<T extends string | null | undefined>(typed: T): T | string {
  if (!typed) return typed;
  return keepOneWay(typed, (_typed, word) => cannotFill(word));
}

/** CHECKIN-ASKS-BE: for a text in which nothing is filled in, a question: the first name is refused in it too. */
export function refuseWords(typed: string): void {
  for (const [word, curly, square] of typed.matchAll(BRACKETS)) {
    const bare = bareOf(curly ?? square);
    if (FIRST_NAME.has(bare) || (curly !== undefined && bare))
      cannotFill(curly === undefined ? word : `{${curly}}`);
  }
}

/**
 * What the client reads. `person` is asked for only when the text has the name in it. A text kept before this
 * change is read by the same spellings; any other bracket in it goes out as its coach typed it.
 */
export async function wordsToSend(
  kept: string,
  person: () => Promise<{ name: string; email: string } | null>,
): Promise<string> {
  const text = keepOneWay(kept, (typed) => typed);
  if (!text.includes(KEPT)) return text;
  const client = await person();
  const name = firstNameOf(realNameOrEmpty(client?.name, client?.email));
  return name ? text.replaceAll(KEPT, () => name) : withoutName(text);
}

/**
 * No name: "there" after a greeting. Elsewhere the name goes with its comma, and a sentence that began with it
 * keeps its capital, an emoji before or after the name too.
 */
function withoutName(text: string): string {
  const bare = text
    .replace(/\{first_name\}['\u2019]s\b/gi, KEPT)
    .replace(/\b(hi|hey|hello|good morning)( +)\{first_name\}/gi, '$1$2there')
    .replace(/, *\{first_name\}/g, '')
    .replace(
      /((?:^|[.!?\n])[^\p{L}\p{N}{.!?\n]*)\{first_name\}[\s,.!?:;\u2013\u2014-]*([^\p{L}\p{N}{]*)(\p{L}?)/gu,
      (_all, before: string, between: string, next: string) =>
        before + between + next.toUpperCase(),
    )
    .replace(/([^\p{L}\p{N}\s] *)\{first_name\},? */gu, '$1')
    .replace(/(?<! ) *\{first_name\}/g, '');
  return /\p{L}/u.test(bare) ? bare : text.replaceAll(KEPT, 'there');
}
