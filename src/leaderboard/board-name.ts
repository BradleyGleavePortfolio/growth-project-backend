import { MEMBER_NAME_FALLBACK } from '../community/member-display-name';
import { checkCommunityText } from '../community/safety/community-content-filter';

/** What was saved, trimmed. A value that is not a name counts as none. */
const NOT_A_NAME = /[^\s@]@[^\s@]+\.[^\s@]/;
function savedName(saved: string | null | undefined): string {
  const name = (saved ?? '').trim();
  return NOT_A_NAME.test(name) ? '' : name;
}

/** A name the board showed, as it is shown now: "Member" when the word filter refuses it since. */
export const shownNow = (name: string): string =>
  checkCommunityText(name).allowed ? name : MEMBER_NAME_FALLBACK;

/**
 * The name of a row of the board: the chosen name ("Member" when the word
 * filter refuses it, as it may have been saved before a term was added), else
 * "{first token} {last-token initial}." of the saved name, else "Member".
 * Never the full name: "Sarah Connor" reads "Sarah C.".
 */
export function boardName(person: {
  name: string | null;
  leaderboard_display_name: string | null;
}): string {
  const chosen = savedName(person.leaderboard_display_name);
  if (chosen) return shownNow(chosen);
  const [first, ...rest] = savedName(person.name).split(/\s+/);
  if (!first) return MEMBER_NAME_FALLBACK;
  const last = rest.pop();
  return last ? `${first} ${last[0]}.` : first;
}
