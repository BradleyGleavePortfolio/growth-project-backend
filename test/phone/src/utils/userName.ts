// @ts-nocheck
/**
 * A person's name as the app draws it (NAME-FALLBACK-M): the one shared helper for "whose name is this".
 *
 * The server saves the email address itself as the name when a Google or Apple sign-up has no name (backend
 * src/auth/auth.service.ts googleAuth and appleAuth), and the address's part before the @ when it adopts an
 * unfinished email sign-up. Neither is a name. Every helper here answers null for them (and for an empty name), and
 * each screen keeps its own words for "no name". Sign-in answers and GET /auth/me carry `name` only; `firstName` and
 * `lastName` are read first for a phone that holds them.
 */

type Text = string | null | undefined;

/** The person fields a name is read from; `email` is the account's address when the caller has it. */
export interface NamedPerson {
  firstName?: Text;
  lastName?: Text;
  name?: Text;
  email?: Text;
}

/** A damaged record on the phone can hold a name or an address that is not text: that is none (NAME-ASK-2-M). */
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** An email address anywhere in the text (no spaces, an @, a dot in the part after it). */
const ADDRESS = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/**
 * True when `name` is an email address or holds one, is the account's `email` in any letter case, or is exactly the
 * part of `email` before the @ (what the server saves from the address).
 */
export function isAddressName(name: string, email?: Text): boolean {
  const n = textOf(name).trim();
  if (!n) return false;
  if (ADDRESS.test(n)) return true;
  const e = textOf(email).trim();
  const at = e.indexOf('@');
  return at > 0 && (n.toLowerCase() === e.toLowerCase() || n === e.slice(0, at));
}

/** The saved name, trimmed with runs of spaces drawn as one; null when it is empty or an address. */
export function nameOrNull(name: Text, email?: Text): string | null {
  const n = textOf(name).trim().replace(/\s+/g, ' ');
  return n && !isAddressName(n, email) ? n : null;
}

/** The first word of a saved name; null when it is empty or an address. */
export function firstNameOrNull(name: Text, email?: Text): string | null {
  return nameOrNull(name, email)?.split(' ')[0] ?? null;
}

/** A coach with no name, inside a sentence; `atStart` is the same words where the sentence begins. */
export const YOUR_COACH = 'your coach';
export const atStart = (who: string): string => (who === YOUR_COACH ? 'Your coach' : who);

/** A person's first name: `firstName` when the phone holds a real one, else the first word of `name`. */
export function firstNameFor(person: NamedPerson | null | undefined): string | null {
  if (!person) return null;
  return nameOrNull(person.firstName, person.email) ?? firstNameOrNull(person.name, person.email);
}

/** A person's full name: `firstName` and `lastName` when the phone holds a real first name, else `name`. */
export function fullNameFor(person: NamedPerson | null | undefined): string | null {
  if (!person) return null;
  const first = nameOrNull(person.firstName, person.email);
  if (first) return [first, nameOrNull(person.lastName, person.email)].filter(Boolean).join(' ');
  return nameOrNull(person.name, person.email);
}

/** Up to two capital initials (first and last word of the full name); empty when there is no name. */
export function initialsFor(person: NamedPerson | null | undefined): string {
  const words = (fullNameFor(person) ?? '').split(' ').filter(Boolean);
  const letter = (w?: string) => (w ? Array.from(w)[0] : '');
  return (letter(words[0]) + (words.length > 1 ? letter(words[words.length - 1]) : '')).toUpperCase();
}
