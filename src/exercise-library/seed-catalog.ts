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

/** "Push-Ups", "push ups" and "PUSH  UP" are all ["push", "up"]. */
function wordsOf(text: string): string[] {
  const plain = text.normalize('NFKD').toLowerCase();
  const joined = plain.replace(/\p{M}|['\u2019]/gu, '');
  return (joined.match(/[\p{L}\p{N}/]+/gu) ?? []).map(singular);
}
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

/** Rows for the typed text, best first; ties keep the order of the list. */
function matching(q: string): ListExercise[] {
  const words = wordsOf(q.slice(0, TYPED_MAX));
  if (words.length === 0) return SEED_EXERCISES;
  return INDEX.flatMap((x) => {
    const score = scoreOf(words, x);
    return score === null ? [] : [{ row: x.row, score }];
  })
    .sort((a, b) => a.score - b.score)
    .map(({ row }) => row);
}

/**
 * Search the list. A row found by a filter is answered with the word that was
 * asked: the phone drops any row that carries another (exerciseCatalogApi.browse).
 */
export function searchSeed(params: SeedSearchParams): { items: ListExercise[]; total: number } {
  const { q = '', muscleGroup, equipment, limit = 20, offset = 0 } = params;
  let items = matching(q);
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
