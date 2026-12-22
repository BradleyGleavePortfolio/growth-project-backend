/**
 * Our own exercise list as the rest of the server reads it (OWN-LIST-BE).
 *
 * The rows are in exercise-list.data.ts. This file gives each one its public id
 * (`seed:<id>`, the form saved workouts hold) and answers a search, an id and a
 * name. It is the only list there is: nothing here asks an outside service.
 */

import type { Exercise } from './exercise.entity';
import { EXERCISE_LIST, type ExerciseListRow } from './exercise-list.data';

/** A row of our list, with every field the list has. */
export type ListExercise = Exercise & ExerciseListRow;

export const SEED_EXERCISES: ListExercise[] = EXERCISE_LIST.map((row) => ({
  ...row,
  id: `seed:${row.id}`,
  gifUrl: '',
  video_url: null,
  video_provider: null,
}));

export interface SeedSearchParams {
  q?: string;
  muscleGroup?: string;
  equipment?: string;
  limit?: number;
  offset?: number;
}

// The phone's filter chips keep the words they always had. These are the ones
// this list has another word for.
const LIST_WORD: ReadonlyMap<string, string> = new Map([
  ['upper arms', 'arms'],
  ['waist', 'core'],
  ['leverage machine', 'machine'],
]);
const listWord = (asked: string): string => LIST_WORD.get(asked) ?? asked;
/** "abs" and "core" are one place on the body: a filter for either shows both. */
const oneCore = (word: string): string => (word === 'abs' ? 'core' : word);

/** Longest typed text that is read. The list has no name near it. */
const TYPED_MAX = 100;

function singular(word: string): string {
  if (word === 'ups') return 'up';
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && /[^s]s$/.test(word)) return word.slice(0, -1);
  return word;
}

function writtenWords(text: string): string[] {
  const plain = text.normalize('NFKD').toLowerCase();
  const joined = plain.replace(/\p{M}|['\u2019]/gu, '');
  return joined.match(/[\p{L}\p{N}/]+/gu) ?? [];
}
/** "Push-Ups", "push ups" and "PUSH  UP" are all ["push", "up"]. */
const wordsOf = (text: string): string[] => writtenWords(text).map(singular);
/** The same words with nothing between them, so "pushup" is "push up". */
const tight = (text: string): string => wordsOf(text).join('');

interface Indexed {
  row: ListExercise;
  name: string;
  nameWords: string[];
  aliases: string[];
  aliasWords: string[][];
  muscles: string[];
  tool: string;
}
const INDEX: readonly Indexed[] = SEED_EXERCISES.map((row) => ({
  row,
  name: tight(row.name),
  nameWords: wordsOf(row.name),
  aliases: row.aliases.map(tight),
  aliasWords: row.aliases.map(wordsOf),
  muscles: [tight(row.target), tight(row.bodyPart)],
  tool: tight(row.equipment),
}));

/** Typed words the list has another word for: the chips', and "lower back". */
const TYPED_WORD: ReadonlyMap<string, string> = new Map(
  [...LIST_WORD, ['lower back', 'erectors'] as const].map(([said, own]) => [
    tight(said),
    tight(own),
  ]),
);

/** Where one typed word is found in a row; lower is better, null is nowhere. */
function placeOf(word: string, x: Indexed): number | null {
  if (x.nameWords.some((w) => w.startsWith(word))) return 0;
  if (x.name.includes(word)) return 1;
  if (x.muscles.some((m) => m.includes(word))) return 3;
  if (x.tool.includes(word)) return 4;
  return null;
}

/** How well a row answers the typed words; lower is better, null is not at all. */
function scoreOf(words: string[], x: Indexed): number | null {
  const typed = words.join('');
  if (x.name === typed) return 0;
  if (x.aliases.includes(typed)) return 1;
  const own = TYPED_WORD.get(typed) ?? typed;
  if (x.tool === own || x.muscles.includes(own)) return 2;
  if (x.name.startsWith(typed)) return 3;
  if (words.every((w) => x.nameWords.includes(w))) return 4;
  if (x.aliasWords.some((alias) => words.every((w) => alias.includes(w)))) return 5;
  const places = words.map((w) => placeOf(w, x));
  const found = places.filter((p): p is number => p !== null);
  // Every word somewhere in the row: the word found furthest from the name counts.
  const byWord = found.length === places.length ? Math.max(...found) : null;
  // Or the whole text inside one other name.
  const byAlias = x.aliases.some((a) => a.includes(typed)) ? 2 : null;
  const best = [byWord, byAlias].filter((p): p is number => p !== null);
  return best.length > 0 ? 6 + Math.min(...best) : null;
}

interface Hit {
  row: ListExercise;
  score: number;
}
/** Rows for the typed text, in the order of the list. */
function matching(q: string): Hit[] {
  const words = wordsOf(q.slice(0, TYPED_MAX));
  return INDEX.flatMap((x) => {
    const score = words.length === 0 ? 0 : scoreOf(words, x);
    return score === null ? [] : [{ row: x.row, score }];
  });
}
/** The scores of a row found by its muscle, body part or tool, not by a name (scoreOf). */
const byMuscleOrTool = (score: number): boolean => score === 2 || score >= 9;

/**
 * Search the list, best first; ties keep its order. Where a muscle, a body part or a tool is what matched, typed or as
 * a chip, the advanced rows come after the others of the same score. A row found by a filter is answered with the word
 * that was asked: the phone drops any row that carries another (exerciseCatalogApi.browse).
 */
export function searchSeed(params: SeedSearchParams): { items: ListExercise[]; total: number } {
  const { q = '', muscleGroup, equipment, limit = 20, offset = 0 } = params;
  const advancedLast = ({ row, score }: Hit): number =>
    row.level === 'advanced' && (muscleGroup || equipment || byMuscleOrTool(score)) ? 1 : 0;
  let items = matching(q)
    .sort((a, b) => a.score - b.score || advancedLast(a) - advancedLast(b))
    .map(({ row }) => row);
  if (muscleGroup) {
    const asked = muscleGroup.toLowerCase();
    const own = oneCore(listWord(asked));
    items = items
      .filter((e) => oneCore(e.bodyPart) === own || oneCore(e.target) === own)
      .map((e) => ({ ...e, bodyPart: asked }));
  }
  if (equipment) {
    const asked = equipment.toLowerCase();
    const own = listWord(asked);
    items = items.filter((e) => e.equipment === own).map((e) => ({ ...e, equipment: asked }));
  }
  return { items: items.slice(offset, offset + limit), total: items.length };
}

const BY_ID: ReadonlyMap<string, ListExercise> = new Map(SEED_EXERCISES.map((e) => [e.id, e]));
// A name wins over another row's other name; the check on the list allows no clash.
const BY_NAME: ReadonlyMap<string, ListExercise> = new Map([
  ...INDEX.flatMap((x) => x.aliases.map((alias) => [alias, x.row] as const)),
  ...INDEX.map((x) => [x.name, x.row] as const),
]);

export function findSeedById(id: string): ListExercise | null {
  return BY_ID.get(id) ?? null;
}

/** The row with this name or other name, however it is typed ("push-ups", "RDL"). */
export function findSeedByName(name: string): ListExercise | null {
  return BY_NAME.get(tight(name)) ?? null;
}

/**
 * One word that stands in the names of several rows ("squat", "bench"): typed alone, it asks for all of them.
 * Not when it is a row's own whole name ("Deadlift"): that asks for the row.
 */
export function fitsManyRows(text: string): boolean {
  const [word, ...more] = wordsOf(text);
  if (more.length > 0 || INDEX.some((x) => x.name === word)) return false;
  return INDEX.filter((x) => x.nameWords.includes(word)).length > 1;
}

/** The text with its last word in the singular: "squats" is "squat". A muscle stays: "lats" is no part of "lateral". */
export function inSingular(text: string): string {
  const word = /\p{L}+$/u.exec(text)?.[0] ?? '';
  const one = singular(word.toLowerCase());
  if (one === word.toLowerCase() || INDEX.some((x) => x.muscles.includes(tight(text)))) return text;
  return text.slice(0, text.length - word.length) + one;
}

/** Most words a name of the list has, and one more for a name typed in pieces ("dead lift"). */
const NAME_WORDS_MAX =
  1 + Math.max(...INDEX.flatMap((x) => [x.nameWords, ...x.aliasWords]).map((w) => w.length));
/** Everyday words that are also a name: "clean up", "clean form" and "get up to 10" name no exercise. */
const EVERYDAY: ReadonlyMap<string, RegExp> = new Map([
  ['clean', /^(up|out|this|that|it|the|these|my|our|reps?|form|technique|movement)$/],
  ['getup', /^to$/],
]);

interface NamedAt {
  key: string;
  row: ListExercise;
  from: number;
  to: number;
}
/** Every name of a row that stands in the words, whole and in order, unless it is a part of a longer name there. */
function namesIn(written: string[]): NamedAt[] {
  const words = written.map(singular);
  const found = words.flatMap((_, from) =>
    words.slice(from, from + NAME_WORDS_MAX).flatMap((_w, i): NamedAt[] => {
      const to = from + i + 1;
      const key = words.slice(from, to).join('');
      const row = BY_NAME.get(key);
      return row && !EVERYDAY.get(key)?.test(written[to] ?? '') ? [{ key, row, from, to }] : [];
    }),
  );
  return found.filter((a) => !found.some((b) => b !== a && b.from <= a.from && b.to >= a.to));
}

// What may stand between a "no" and the name it is about: "no more than" is not here, "do not add any more" is.
const SMALL_WORD =
  '(?:the|an?|any|all|some|more|extra|other|another|such|of|my|our|your|their|this|that|these|those|sets?|reps?|x|\\d+(?:x\\d+)?|' +
  'add|adding|include|including|use|using|do|doing|program|programming|put|give|let|want|like|need|me|us|them)';
const NOT = '(?<!why )(?:no|not|never|dont|doesnt|didnt|cant|cannot|wont|shouldnt)';
const AVOID =
  'without|(?:instead|rid) of|(?:rather|other) than|(?:away|swap|switch|move) from|not ready (?:yet )?for|no need for|(?:take|leave) out|' +
  '(?<!(?:not|dont|never) )(?:avoid|avoiding|skip|skipping|exclude|excluding|except|remove|removing|omit|delete|stop|ban|cut|' +
  'drop(?! sets?\\b)|swap|swapping|replace|replacing|switch|trade)(?: out)?';
const REFUSED_BEFORE = new RegExp(
  `(?:^| )(?:${NOT}(?: (?:to|${SMALL_WORD}))*|(?:${AVOID})(?: ${SMALL_WORD})*)$`,
);
/** "no dips or muscle ups": the second name belongs to the same "no". */
const SAME_LIST = /^(?:or|nor|and)(?: (?:the|an?|any|more))*$/;
/** A new thought starts here. A colon is not one: "Avoid: muscle ups". */
const THOUGHT_END = /[.,;!?()\n]|\s[-\u2013]\s|\u2014|(?<!\d)\/|\/(?!\d)/;
/** "Good morning, please add rows" greets; "Good morning 3x8" and "Good mornings" do not. */
const GREETING = /^\s*good morning\b(?!\s*(?:[-:(\dx]|and\b|with\b|for\b))/i;

/**
 * The ids of the rows a coach's text asks for by name, for the check of the level alone (an injury has its own,
 * stricter rule). Any name of the row counts, by whole words, with hyphens and plurals ignored. A name does not
 * count when a word like "no", "avoid" or "swap" stands right before it.
 */
export function rowsAskedFor(text: string): ReadonlySet<string> {
  const asked = new Set<string>();
  const plain = text.replace(GREETING, '').replace(/\bw\/o\b/gi, 'without');
  for (const thought of plain.split(THOUGHT_END)) {
    const written = writtenWords(thought);
    let refusedTo: number | null = null;
    for (const { row, from, to } of namesIn(written)) {
      const sameList: boolean =
        refusedTo !== null && SAME_LIST.test(written.slice(refusedTo, from).join(' '));
      const refused = sameList || REFUSED_BEFORE.test(written.slice(0, from).join(' '));
      if (refused) refusedTo = to;
      else asked.add(row.id);
    }
  }
  return asked;
}

const MANY_WORDS: ReadonlySet<string> = new Set(
  INDEX.flatMap((x) => [x.nameWords, ...x.aliasWords])
    .filter((words) => words.length > 1)
    .map((words) => words.join('')),
);
/**
 * The row whose name stands whole and in order inside a longer written one, for a name that is no row itself:
 * "Dumbbell Arnold Press" is an Arnold Press. Only names of two words or more; the longest, and of two as long the last.
 */
export function findSeedInside(name: string): ListExercise | null {
  const inside = namesIn(writtenWords(name)).filter(({ key }) => MANY_WORDS.has(key));
  return (
    inside.reduce<NamedAt | null>(
      (best, x) => (best && best.key.length > x.key.length ? best : x),
      null,
    )?.row ?? null
  );
}
