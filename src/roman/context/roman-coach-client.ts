/**
 * COACH-ROMAN-CLIENT-BE: which client a coach means, found in code from the names of the coach's clients and the words
 * of the message, never by the model, and the sentences code itself says about it. Pure functions, no I/O.
 */
import type { User } from '@prisma/client';

export type CoachClient = Pick<User, 'id' | 'name'>;

/**
 * Names that are also everyday words ("Will Sarah train today", "chicken with rice", "a max squat"). Such a name
 * counts only with the other half of the name, or with a capital letter and not as the first word of a sentence.
 */
export const EVERYDAY_NAMES: ReadonlySet<string> = new Set(
  (
    'will mark grace hope rich may april june art bill pat drew chase long young day rose joy faith summer ray dean ' +
    'hunter mason page price king best little ' +
    'max miles jack frank skip chip herb dawn eve christian patience angel sunny honey candy olive ginger basil ' +
    'rice berry bacon lamb fish bean burns cook baker walker strong power weeks small short sharp love heart ' +
    'wood stone field banks cash white brown green black gray grey sky star storm rest fast good major case summers winter winters ' +
    'a an am any as at be by can do go ha had has he her him his how i if in is it la le me my no of on one or our out ' +
    'say see she so son song sun the to too up us we who why you coach roman'
  ).split(' '),
);
/** "Hey Roman", "Hi Coach", "should I": not a client by themselves, unless the client has no other name. */
const NEVER_ALONE: ReadonlySet<string> = new Set(['roman', 'coach', 'i']);

const PLAIN: Record<string, string> = { ł: 'l', ø: 'o', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' };
/** Capital letters, accents and apostrophes do not matter. */
const fold = (word: string): string =>
  word
    .normalize('NFD')
    .replace(/[\p{M}'\u2019]/gu, '')
    .toLowerCase()
    .replace(/[łøđßæœı]/g, (c) => PLAIN[c]);
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['\u2019][\p{L}\p{M}\p{N}]+)*/gu;

/** A client's name as Roman says it: one line, letters and the marks a name has, at most 60. */
export const clientName = (name: string): string =>
  name
    .replace(/[^\p{L}\p{M}\p{N}'\u2019. -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
const partsOf = (name: string): string[] => {
  const parts = clientName(name).match(WORD) ?? [];
  return parts.length > 2
    ? parts.filter((p, i) => i === 0 || !/^(jr|sr|ii|iii|iv)$/i.test(p))
    : parts;
};
export const firstNameOf = (name: string): string => partsOf(name)[0] ?? '';

/** `named`: written like a name, with a capital letter that no sentence start and no shouting explains. */
type Said = { word: string; named: boolean };
function saidIn(message: string): Said[] {
  const shouted = !/\p{Ll}/u.test(message);
  let end = 0;
  return [...message.matchAll(WORD)].map((m, i) => {
    const starts = i === 0 || /[.!?:\n]/.test(message.slice(end, m.index));
    end = (m.index ?? 0) + m[0].length;
    const word = fold(m[0].replace(/['\u2019]s$/i, ''));
    return { word, named: !starts && !shouted && /^\p{Lu}/u.test(m[0]) };
  });
}

/** How well a name fits at one place: 0 not, then last name, first name, first with last (or middle), full name. */
type Fit = { rank: number; called: string[] };
const NO_FIT: Fit = { rank: 0, called: [''] };

function fitAt(parts: string[], said: Said[], at: number, asked: boolean): Fit {
  const words = parts.map(fold);
  const n = words.length;
  const stands = (want: string[]) => want.every((w, i) => said[at + i]?.word === w);
  if (n > 1 && stands(words)) return { rank: 100 + n, called: parts };
  for (let k = n - 1; k > 1; k--) {
    if (stands(words.slice(0, k))) return { rank: 50 + k, called: parts.slice(0, k) };
  }
  if (n > 2 && stands([words[0], words[n - 1]])) {
    return { rank: 52, called: [parts[0], parts[n - 1]] };
  }
  const { word, named } = said[at];
  // The answer to "Which one do you mean?" may be the bare name: "Long", or "Sarah" for the client with no other name.
  const bare = asked && said.length <= 2;
  const everyday = EVERYDAY_NAMES.has(word) || !/\p{L}.*\p{L}/u.test(word);
  if (!bare && everyday && (!named || (n > 1 && NEVER_ALONE.has(word)))) return NO_FIT;
  if (word === words[0]) return { rank: bare && n === 1 ? 101 : 2, called: [parts[0]] };
  return n > 1 && word === words[n - 1] ? { rank: 1, called: [parts[n - 1]] } : NO_FIT;
}

/** One name in the message, as it stands in Clients, and every client it fits equally. */
type Hit = { called: string; clients: CoachClient[] };
export type FoundClient =
  | { kind: 'nobody' }
  | { kind: 'one'; client: CoachClient }
  /** One name that fits several clients equally, or several names in one message. */
  | { kind: 'unclear'; clients: CoachClient[]; question: string };

/** Whom the message names. `asked`: it answers Roman's own question, and `clients` are the ones that were asked about. */
export function findCoachClient(
  clients: readonly CoachClient[],
  message: string,
  asked = false,
): FoundClient {
  const said = saidIn(message);
  const roster = clients
    .map((client) => ({ client, parts: partsOf(client.name) }))
    .filter((c) => c.parts.length > 0);
  const hits: Hit[] = [];
  for (let at = 0; at < said.length; ) {
    let best = NO_FIT;
    let who: CoachClient[] = [];
    for (const { client, parts } of roster) {
      const fit = fitAt(parts, said, at, asked);
      if (fit.rank === 0 || fit.rank < best.rank) continue;
      who = fit.rank > best.rank ? [client] : [...who, client];
      if (fit.rank > best.rank) best = fit;
    }
    if (who.length > 0) hits.push({ called: best.called.join(' '), clients: who });
    at += best.called.length;
  }
  // Each name once; and in "Sarah Kim ... Sarah" the second name is the client the first one already found.
  const idsOf = (hit: Hit) => hit.clients.map((c) => c.id).join(' ');
  const sure = new Set(hits.filter((h) => h.clients.length === 1).map(idsOf));
  const named = hits.filter(
    (h, i) =>
      (h.clients.length === 1 || !h.clients.some((c) => sure.has(c.id))) &&
      hits.findIndex((other) => idsOf(other) === idsOf(h)) === i,
  );
  if (named.length === 0) return { kind: 'nobody' };
  const [only] = named;
  if (named.length === 1 && only.clients.length === 1)
    return { kind: 'one', client: only.clients[0] };
  return {
    kind: 'unclear',
    clients: named.flatMap((h) => h.clients),
    question: named.length === 1 ? whichOne(only) : oneAtATime(named),
  };
}

const COUNTS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const MOST_BY_NAME = 5;
const listed = (names: string[], word: 'and' | 'or'): string =>
  names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} ${word} ${names[names.length - 1]}`;

function whichOne({ called, clients }: Hit): string {
  const names = clients.map((c) => clientName(c.name)).sort((a, b) => a.localeCompare(b));
  const have = `You have ${COUNTS[names.length - 2] ?? names.length} clients called ${called}`;
  if (new Set(names.map(fold)).size === 1) {
    return `${have}. The names are the same, and each one's page in Clients shows the numbers.`;
  }
  const more = names.length - MOST_BY_NAME;
  const shown = more > 0 ? [...names.slice(0, MOST_BY_NAME), `${more} more`] : names;
  return `${have}: ${listed(shown, 'and')}. Which one do you mean?`;
}

const oneAtATime = (named: Hit[]): string =>
  `I look at one client at a time. ${listed(
    named.slice(0, MOST_BY_NAME).map((h) => h.called),
    'or',
  )} first?`;

export const notAllowedLine = (first: string): string =>
  `${first} has not allowed AI help, so I answered without ${first}'s data.`;
export const notReadLine = (first: string): string =>
  `I could not read ${first}'s data just now. ${first}'s page in Clients has it.`;
