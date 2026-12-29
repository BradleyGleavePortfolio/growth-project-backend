/**
 * COACH-ROMAN-CLIENT-BE: which client a coach means, found in code from the names of the coach's clients and the words
 * of the message, never by the model, and the sentences code itself says about it. Pure functions, no I/O.
 */
import type { User } from '@prisma/client';

export type CoachClient = Pick<User, 'id' | 'name'>;

const words = (text: string): string[] => text.split(' ');
const WEEKDAYS = words('monday tuesday wednesday thursday friday saturday sunday');
/** Days, months and seasons: also with a capital letter a time and no client in "on Monday", "in May", "May 5". */
const CALENDAR: ReadonlySet<string> = new Set([
  ...WEEKDAYS,
  ...words(
    'january february march april may june july august september october november december spring summer autumn winter',
  ),
]);
/** The small words of any sentence, and whom the coach speaks to. */
const SMALL_WORDS: ReadonlySet<string> = new Set(
  words(
    'a an am any as at be by can do go ha had has he her him his how i if in is it la le me my no of on one or our out ' +
      'say see she so son song sun the to too up us we who why you coach roman',
  ),
);
/**
 * Names that are also everyday words ("Will Sarah train today", "chicken with rice", "hill sprints"). Such a name counts
 * as a full name, with 's, as the whole message, or with a capital letter and not as the first word of a sentence.
 */
export const EVERYDAY_NAMES: ReadonlySet<string> = new Set([
  ...SMALL_WORDS,
  ...CALENDAR,
  ...words(
    'will mark grace hope rich art bill pat drew chase long young day rose joy faith ray dean hunter mason page price king ' +
      'best little max miles jack frank skip chip herb dawn eve christian patience angel sunny honey candy olive ginger ' +
      'basil rice berry bacon lamb fish bean burns cook baker walker strong power weeks small short sharp love heart wood ' +
      'stone field banks cash white brown green black gray grey sky star storm rest fast good major case summers winters ' +
      // The gym, the kitchen and the season.
      'smith hill hills wall walls bell ball grant park parks chin shin cross press bridge bridges pike bench cable mat ' +
      'farmer pace rush speed swift light pool post quick hurt pain hand head back foot bone bones ham curry pepper ' +
      'cherry peach salmon fry stew water lake woods snow frost rain cold early high low wise ' +
      'worth way means nice more new hall house guy self true gold silver west east north south',
  ),
]);
/** "Hey Roman", "Hi Coach", "should I": not a client by themselves, unless the client has no other name. */
const NEVER_ALONE: ReadonlySet<string> = new Set(['roman', 'coach', 'i']);
/** Round the name in an answer: "I mean Bell", "the Baker one", "start with Grace", "Bell, how is the food". */
const OPENS: ReadonlySet<string> = new Set(
  words('no yes yeah ok okay oh sorry i mean meant the it is start with'),
);
const CLOSES: ReadonlySet<string> = new Set(words('one first please pls thanks thx ok'));
/** Things that carry a person's name: passed over before any client is looked for. */
const FIXED_TERMS =
  /\b(?:granny smith|(?:smith|hack) (?:machine|squat|bench|rack|row|press|lunge|deadlift|split squat|hip thrust|calf raise|bar|incline)|black friday|any chance of|(?:arnold|larsen|tate) press|(?:jefferson|anderson) (?:curl|squat|deadlift)|(?:meadows|yates) row|cooper test|bruce protocol|harris[ -]benedict|graham cracker|ezekiel bread|(?:caesar|cobb) salad|quick workout)(?:e?s)?\b/giu;
/** Right before a day, a month or a season: a time. Right before any everyday word: a thing ("on the Smith"). */
const A_TIME =
  /\b(?:on|in|into|since|until|till|last|this|next|every|each|from|by|before|after|during|early|late|mid|my|your|our|(?:end|start|beginning|middle|rest) of)[ -]$/i;
const A_THING = /\b(?:the|an?|one)[ -]$/i;
/** Right behind it: "May 5", "Monday, Wednesday and Friday". */
const DATED = new RegExp(
  `^(?: \\d|(?:, | ?[/&-] ?| (?:and|or|to|through) )(?:${[...CALENDAR].join('|')})\\b)`,
  'i',
);
/** With a capital letter beside a name and yet no other half of it: "Is Sarah", "Mrs Kim", "Roman, did Kim". */
const NO_NAME: ReadonlySet<string> = new Set([
  ...SMALL_WORDS,
  ...words(
    'and but then than that these those there here does did was were are been have could would should might must shall ' +
      'will let when where which while what whats whose hows for about with without into over after before since until ' +
      'also now today tonight yesterday tomorrow ok okay yes hey hi hello dear thanks please compare check show tell give ' +
      'ask review update message write plan help send remind mr mrs ms miss dr client',
  ),
]);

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

type Said = {
  word: string;
  /** Written with a capital letter as a name is, in a message where that says something. */
  capital: boolean;
  /** The first word of a sentence: its capital letter says nothing. */
  starts: boolean;
  /** Written like a name, or with 's: also an everyday word is a client then. */
  named: boolean;
  /** Only a space or a hyphen stands before it, so both may be halves of one name. */
  joined: boolean;
  /** Nothing or a mark stands right behind it: "Bell, how is the food". */
  ends: boolean;
};
function saidIn(text: string): Said[] {
  const message = text.replace(FIXED_TERMS, (term) => '|'.repeat(term.length));
  const found = [...message.matchAll(WORD)];
  const shouted =
    !/\p{Ll}/u.test(message) ||
    (found.length > 3 && found.every(([w]) => /^[\p{Lu}\p{N}]/u.test(w)));
  let end = 0;
  let owned = false;
  return found.map((m, i) => {
    const at = m.index ?? 0;
    const [before, gap] = [message.slice(Math.max(0, at - 20), at), message.slice(end, at)];
    const starts = i === 0 || /[.!?:\n]/.test(gap);
    const joined = i > 0 && !owned && /^(?: +|-)$/.test(gap);
    end = at + m[0].length;
    owned = /['\u2019]s$/i.test(m[0]);
    const word = fold(m[0].replace(/['\u2019]s$/i, ''));
    const thing =
      A_THING.test(before) ||
      (CALENDAR.has(word) && (A_TIME.test(before) || DATED.test(message.slice(end))));
    const upper = !shouted && /^\p{Lu}/u.test(m[0]);
    const capital = upper && /^.$|\p{Ll}/u.test(m[0]); // not "OK", "PR"
    const named = !thing && ((upper && !starts) || (owned && !SMALL_WORDS.has(word)));
    const ends = /^\s*(?:$|[.,;:!?\n]|[\u2013\u2014-] )/.test(message.slice(end));
    return { word, capital, starts, named, joined, ends };
  });
}

/** How well a name fits at one place: 0 not, then last name, first name, first with last (or middle), full name. */
type Fit = { rank: number; called: string[] };
const NO_FIT: Fit = { rank: 0, called: [''] };
const FULL = 50;

/**
 * "Sarah Miller", "Tom Kim": the capitalised word right beside half a name, when it is no part of this client's name,
 * makes it somebody else. The first word of a sentence does so before a last name only ("Tom Kim?", not "Review Sarah").
 */
function isSomebodyElse(names: string[], said: Said[], at: number, last: boolean): boolean {
  const other = (s: Said | undefined): boolean =>
    !!s?.capital &&
    !names.some((w) => w === s.word || (s.word.length === 1 && w.startsWith(s.word)));
  const [before, after] = [said[at - 1], said[at + 1]];
  return (
    (said[at].joined &&
      other(before) &&
      (!before.starts || last) &&
      !NO_NAME.has(before.word) &&
      !CALENDAR.has(before.word)) ||
    (!!after?.joined && other(after) && !NO_NAME.has(after.word) && !WEEKDAYS.includes(after.word))
  );
}

function fitAt(parts: string[], said: Said[], at: number, asked: boolean): Fit {
  const names = parts.map(fold);
  const n = names.length;
  const stands = (want: string[]) => want.every((w, i) => said[at + i]?.word === w);
  if (n > 1 && stands(names)) return { rank: 100 + n, called: parts };
  for (let k = n - 1; k > 1; k--) {
    if (stands(names.slice(0, k))) return { rank: FULL + k, called: parts.slice(0, k) };
  }
  if (n > 2 && stands([names[0], names[n - 1]])) {
    return { rank: FULL + 2, called: [parts[0], parts[n - 1]] };
  }
  const { word, named } = said[at];
  const first = word === names[0];
  if (!first && (n === 1 || word !== names[n - 1])) return NO_FIT;
  // The answer to "Which one do you mean?" may be the bare name: "Long", or "Sarah" for the client with no other name.
  const opened =
    (said[at].ends || CLOSES.has(said[at + 1]?.word)) &&
    said.slice(0, at).every((s) => OPENS.has(s.word));
  const answers = asked && (said.length <= 2 || opened);
  const letters = /\p{L}.*\p{L}/u.test(word);
  const bare = answers || (said.length === 1 && letters && !SMALL_WORDS.has(word));
  const everyday = EVERYDAY_NAMES.has(word) || !letters;
  if (!bare && everyday && (!named || (n > 1 && NEVER_ALONE.has(word)))) return NO_FIT;
  // "30 min", "how many cal": a unit.
  if (/^(?:min|cal)$/.test(word) && /^(?:\d|many$)/.test(said[at - 1]?.word ?? '')) return NO_FIT;
  if (!(asked && opened) && isSomebodyElse(names, said, at, !first)) return NO_FIT;
  if (first) return { rank: answers && n === 1 ? FULL + 1 : 2, called: [parts[0]] };
  return { rank: 1, called: [parts[n - 1]] };
}

/** One name in the message, as it stands in Clients, and every client it fits equally. */
type Hit = { called: string; clients: CoachClient[]; full: boolean };
export type FoundClient =
  | { kind: 'nobody' }
  /** `full`: by first and last name, not by half of it. */
  | { kind: 'one'; client: CoachClient; full: boolean }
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
    if (who.length > 0) {
      hits.push({ called: best.called.join(' '), clients: who, full: best.rank >= FULL });
    }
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
  if (named.length === 1 && only.clients.length === 1) {
    const full = hits.some((h) => h.full && idsOf(h) === idsOf(only));
    return { kind: 'one', client: only.clients[0], full };
  }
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
