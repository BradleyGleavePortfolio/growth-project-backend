import { realNameOrEmpty } from '../common/person-name';

/**
 * Client privacy in community (owner rule, community goal state item 9):
 * other members see a person's FIRST name. Full names, emails and
 * membership details stay on coach/owner surfaces (roster coach view,
 * moderation queue, coach inbox). In a space open to all of a coach's clients
 * (FULL_NAME_VISIBILITY) that coach reads full names too, and is read by the
 * full name; the clients read each other's first names, and the full name of
 * one who said yes (fullNamesFor, full-name-choice.ts; the owner, 12-30, in
 * place of #C6-MEMBER-NAMES and #C6-NAMES-EVERYWHERE).
 *
 * Returns the first whitespace-separated token of the stored name, or
 * "Member" when no name is stored or only an address is.
 */
export const MEMBER_NAME_FALLBACK = 'Member';

export function memberFirstName(name: string | null | undefined): string {
  return realNameOrEmpty(name, null).split(/\s+/)[0] || MEMBER_NAME_FALLBACK;
}

/** #C6-MEMBER-NAMES: the stored name in full, or "Member" when none is stored or only an address is. */
export function memberFullName(name: string | null | undefined): string {
  return realNameOrEmpty(name, null) || MEMBER_NAME_FALLBACK;
}

/** The one kind of space with full names in it (fullNamesFor says whose, and for whom). */
export const FULL_NAME_VISIBILITY = 'clients';

/** The full name where the rule allows it (fullNamesFor), else the first name. */
export const memberName = (name: string | null | undefined, full: boolean): string =>
  (full ? memberFullName : memberFirstName)(name);

/** The same, but null when no name is saved or only an address is: for an answer whose page has words of its own then. */
export const savedNameOrNull = (name: string | null | undefined, full: boolean): string | null =>
  realNameOrEmpty(name, null) ? memberName(name, full) : null;
