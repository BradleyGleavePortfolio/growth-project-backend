/**
 * Client privacy in community (owner rule, community goal state item 9):
 * other members see a person's FIRST name. Full names, emails and
 * membership details stay on coach/owner surfaces (roster coach view,
 * moderation queue, coach inbox). One exception (#C6-MEMBER-NAMES,
 * #C6-NAMES-EVERYWHERE): people in a space open to all of a coach's clients
 * (FULL_NAME_VISIBILITY) see each other's full names on its roster, its posts
 * and comments, and the coach's Hall, wins and leaderboard (fullNamesFor).
 *
 * Returns the first whitespace-separated token of the stored name, or
 * "Member" when no name is stored. A stored name that is an email address
 * (isAddressName) counts as none: accounts saved before NAME-SOURCE-BE can
 * hold one, and other members would read it.
 */
import { isAddressName } from '../common/person-name';

export const MEMBER_NAME_FALLBACK = 'Member';

export function memberFirstName(name: string | null | undefined): string {
  return memberFullName(name).split(/\s+/)[0];
}

/** #C6-MEMBER-NAMES: the stored name in full, or "Member" when none is stored (an address is none). */
export function memberFullName(name: string | null | undefined): string {
  const stored = name?.trim() ?? '';
  return isAddressName(stored, null) ? MEMBER_NAME_FALLBACK : stored || MEMBER_NAME_FALLBACK;
}

/** The one kind of space whose people see each other's full names. */
export const FULL_NAME_VISIBILITY = 'clients';

/** The full name where the rule allows it (fullNamesFor), else the first name. */
export const memberName = (name: string | null | undefined, full: boolean): string =>
  (full ? memberFullName : memberFirstName)(name);
