// @ts-nocheck
/**
 * EXERCISE-LIST-M: how the phone reads the exercise list inside the app (src/data/exerciseList.ts): its rows for the
 * two client pickers, their search, and a row by id or by name.
 *
 * The search is the server's own, copied from growth-project-backend src/exercise-library/seed-catalog.ts (the same
 * commit as the rows): its order, its plural rule and its word map. When the server's changes, change this too.
 */
import { EXERCISE_LIST, type ExerciseListRow } from '../../data/exerciseList';

/** A row as the pickers hold it. `muscle` is its chip word. */
export type PickerExercise = Pick<ExerciseListRow, 'id' | 'name' | 'equipment'> & { muscle: string }
  & Partial<Pick<ExerciseListRow, 'aliases' | 'bodyPart' | 'target' | 'level'>>;

/** The chip a row is under. The forearm rows have none: they are found under All and by typing. */
function chipWord({ bodyPart, target }: ExerciseListRow): string {
  if (bodyPart === 'mobility') return 'stretching';
  if (target === 'full body') return 'full body';
  if (bodyPart.endsWith(' legs')) return 'legs';
  if (bodyPart !== 'arms') return bodyPart;
  return target === 'front delts' ? 'shoulders' : target;
}

export const PICKER_ROWS: PickerExercise[] = EXERCISE_LIST.map((row) => ({ ...row, muscle: chipWord(row) }));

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

/** Typed words the list has another word for: the coach's chips', and "lower back". */
const TYPED_WORD: ReadonlyMap<string, string> = new Map([
  ['upper arms', 'arms'], ['waist', 'core'], ['leverage machine', 'machine'], ['lower back', 'erectors'],
].map(([said, own]) => [tight(said), tight(own)]));

const indexed = (row: PickerExercise) => ({
  name: tight(row.name),
  nameWords: wordsOf(row.name),
  aliases: (row.aliases ?? []).map(tight),
  aliasWords: (row.aliases ?? []).map(wordsOf),
  muscles: [row.target, row.bodyPart].flatMap((m) => (m ? [tight(m)] : [])),
  tool: tight(row.equipment),
  chip: tight(row.muscle),
});
type Indexed = ReturnType<typeof indexed>;
// Each row is read into its words once, however many letters are typed.
const INDEX = new WeakMap<PickerExercise, Indexed>();
function indexOf(row: PickerExercise): Indexed {
  const x = INDEX.get(row) ?? indexed(row);
  INDEX.set(row, x);
  return x;
}

/** Where one typed word is found in a row; lower is better, null is nowhere. */
function placeOf(word: string, x: Indexed): number | null {
  if (x.nameWords.some((w) => w.startsWith(word))) return 0;
  if (x.name.includes(word)) return 1;
  if (x.muscles.some((m) => m.includes(word))) return 3;
  if (x.tool.includes(word)) return 4;
  // The phone's own: the start of the chip's word, which the picker shows on the row, after the server's answers.
  return x.chip.startsWith(word) ? 5 : null;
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

/** The scores of a row found by its muscle, body part, tool or chip word, not by a name (scoreOf). */
const byMuscleOrTool = (score: number): boolean => score === 2 || score >= 9;

/**
 * The rows a picker shows for its chip ('All' is every row) and its typed text, best first; ties keep the list's order.
 * Where a muscle, a body part or a tool is what matched, typed or as a chip, the advanced rows come after the others of
 * the same score.
 */
export function pickExercises<T extends PickerExercise>(rows: readonly T[], typed: string, chip: string): T[] {
  const words = wordsOf(typed.slice(0, TYPED_MAX));
  const advancedLast = (row: T, score: number): number =>
    (row.level === 'advanced' && (chip !== 'All' || byMuscleOrTool(score)) ? 1 : 0);
  return rows
    .filter((row) => chip === 'All' || row.muscle.toLowerCase() === chip.toLowerCase())
    .flatMap((row) => {
      const score = words.length === 0 ? 0 : scoreOf(words, indexOf(row));
      return score === null ? [] : [{ row, score, last: advancedLast(row, score) }];
    })
    .sort((a, b) => a.score - b.score || a.last - b.last)
    .map(({ row }) => row);
}

const BY_NAME = new WeakMap<readonly PickerExercise[], Map<string, PickerExercise | null>>();
/**
 * The row with this name or other name, however it is written ("Push-Ups" is Push Up). A name wins over another row's
 * other name; an other name two rows share is nobody's.
 */
export function exerciseByName<T extends PickerExercise>(rows: readonly T[], name: string): T | undefined {
  let named = BY_NAME.get(rows);
  if (!named) {
    named = new Map();
    for (const row of rows) for (const a of new Set(indexOf(row).aliases)) named.set(a, named.has(a) ? null : row);
    for (const row of rows) named.set(indexOf(row).name, row);
    BY_NAME.set(rows, named);
  }
  return (named.get(tight(name)) ?? undefined) as T | undefined;
}

const BY_ID: ReadonlyMap<string, PickerExercise> = new Map(PICKER_ROWS.map((row) => [row.id, row]));
/**
 * The list's row for a `seed:` id, or for the words the coach's builder saves as an id ("barbell-back-squat" is Back
 * Squat), as the server reads one (GET /exercises/:id). An id of digits is an outside one; that, an id the phone made
 * and words the list does not know have no row.
 */
export const exerciseById = (id: string): PickerExercise | undefined =>
  BY_ID.get(id) ?? (/^\d+$/.test(id) ? undefined : exerciseByName(PICKER_ROWS, id));

/** A name as it was saved; capitals and spaces at its ends do not count. A saved exercise with no name reads "". */
export const savedName = (name: string | null | undefined): string => (name ?? '').trim().toLowerCase();

// Every past exercise is compared with today's at each draw of the live workout, so a name is looked up once.
const KEYS = new Map<string | null | undefined, string>();
/**
 * One key for one exercise, for every page that groups or compares lifts: the list's own name for any name of a row,
 * else the name itself.
 */
export function exerciseNameKey(name: string | null | undefined): string {
  const key = KEYS.get(name) ?? savedName(exerciseByName(PICKER_ROWS, name ?? '')?.name ?? name);
  KEYS.set(name, key);
  return key;
}
