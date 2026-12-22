/**
 * NAME-SOURCE-BE: whether a name is a person's real name, in one place. Google and Apple can sign a
 * person up without one; the server then saves '' and never the email address, which other people
 * would read as the name. '' is what a later sign-in with a real name, or the phone's one-time
 * question, can tell apart from a name the person gave.
 *
 * The rule is the phone's own (isAddressName in its src/utils/userName.ts); keep the two the same.
 */
type Text = string | null | undefined;

/** An email address anywhere in the text (no spaces, an at sign, a dot in the part after it). */
const ADDRESS = /[^\s@]@[^\s@]+\.[^\s@]/;

/**
 * True when `name` holds an email address, is the account's `email` in any letter case, or is
 * exactly the part of `email` before the at sign.
 */
export function isAddressName(name: string, email: Text): boolean {
  const n = name.trim();
  if (!n) return false;
  if (ADDRESS.test(n)) return true;
  const e = (email ?? '').trim();
  const at = e.indexOf('@');
  return at > 0 && (n.toLowerCase() === e.toLowerCase() || n === e.slice(0, at));
}

/** A name to save, trimmed; '' when it is missing, blank or only the address. */
export function realNameOrEmpty(name: unknown, email: Text): string {
  const n = typeof name === 'string' ? name.trim() : '';
  return isAddressName(n, email) ? '' : n;
}

/**
 * What a returning Google or Apple sign-in saves: the real name it `brought` (realNameOrEmpty), and
 * only where the saved one is not real. A real saved name is never replaced.
 */
export function nameUpgrade(
  saved: { name: Text; email: Text },
  brought: string,
): { name?: string } {
  return brought && !realNameOrEmpty(saved.name, saved.email) ? { name: brought } : {};
}

/**
 * A saved name as other people read it: `none`, the words for a person with no name, when it is
 * blank or holds an address. Never put clientForCoach's answer through it: that holds one.
 */
export function personName<T>(name: Text, none: T): string | T {
  return realNameOrEmpty(name, null) || none;
}

/**
 * A client's name where their coach, or the assistant coach given that client, reads it and the same
 * row does not show the email: the real name, or "Client (the email)", so two clients with no name
 * can be told apart. Made last, on the way out. No `email` for a coach who no longer has the client
 * or who only leads a space the client is in. Never for a push, another client, a space member or a
 * guest.
 */
export function clientForCoach(name: Text, email: Text): string {
  const address = (email ?? '').trim();
  return realNameOrEmpty(name, null) || (address ? `Client (${address})` : 'Client');
}
