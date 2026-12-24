// @ts-nocheck
/**
 * FIX-1343-4: one reading of a word. The word search (food.service.ts foodWordQueries, src/brand-foods/brand-foods.read.ts)
 * asks Postgres' 'english' text search, which takes every word to its root: "dried" and "dry" are one word for it. The rule
 * that says which row stands first (food.service.ts holdsEveryWord) reads a word with wordRoot, so two words are one for
 * the rule when they are one for Postgres. test/rls/food-word-root-rls.spec.ts holds every word of the food lists against
 * Postgres, both ways.
 */

/**
 * Words the rule reads as they are written, though Postgres gives them the root of another word. This list is the only
 * difference there may be; a word that is read wrong is mended in snowballRoot, never here.
 */
export const KEPT_AS_WRITTEN: readonly { word: string; ending?: true; why: string }[] = [
  // As an ending, because a word is also read joined to the one after it: "waffle fried" is not "waffle fries".
  { word: 'fried', ending: true, why: 'fries are another food' },
  // Brands people know by this one word, that lost their own food to the other word's in the whole USDA list.
  { word: 'oatly', why: 'a brand of oat drinks, and its root is "oat"' },
  { word: 'wonderful', why: 'a brand of nuts, and its root is "wonder", a brand of bread' },
  { word: 'icee', why: 'a brand of slush drinks, and its root is "ice"' },
  { word: 'grainful', why: 'a brand of oat meals, and its root is "grain"' },
  { word: 'solely', why: 'a brand of fruit strips, and its root is "sole", a fish' },
];

/** The root of one word: a lower case run of letters and digits without accents. */
export const wordRoot = (word: string): string =>
  KEPT_AS_WRITTEN.find((k) => !k.ending && word.replace(/s$/, '') === k.word)?.word ??
  (KEPT_AS_WRITTEN.some((k) => k.ending && word.endsWith(k.word)) ? word : snowballRoot(word));

/** Words that follow no step. */
const OWN_ROOT = new Map(
  (
    'skis:ski skies:sky dying:die lying:lie tying:tie idly:idl gently:gentl ugly:ugli early:earli only:onli ' +
    'singly:singl sky:sky news:news howe:howe atlas:atlas cosmos:cosmos bias:bias andes:andes'
  )
    .split(' ')
    .map((pair): [string, string] => [pair.split(':')[0], pair.split(':')[1]]),
);
/** The same, once a plural "s" is off. */
const WHOLE = /^(inning|outing|canning|herring|earring|proceed|exceed|succeed)$/;

/** The endings of one step, each with what stands in its place. */
interface Endings {
  at: RegExp;
  to: ReadonlyMap<string, string>;
}
/** `table`: what stands in their place, then the endings. */
const endings = (table: Record<string, string>): Endings => {
  const to = new Map(
    Object.entries(table).flatMap(([put, list]) =>
      list.split(' ').map((end): [string, string] => [end, put]),
    ),
  );
  return { at: new RegExp(`(${[...to.keys()].join('|')})$`), to };
};
const STEP_2 = endings({
  al: 'alism aliti alli',
  ate: 'ational ation ator',
  ble: 'biliti bli',
  ive: 'iveness iviti',
  ize: 'izer ization',
  ful: 'fulness fulli',
  ous: 'ousness ousli',
  tion: 'tional',
  ence: 'enci',
  ance: 'anci',
  able: 'abli',
  ent: 'entli',
  less: 'lessli',
  og: 'ogi',
  '': 'li',
});
const STEP_3 = endings({
  tion: 'tional',
  ate: 'ational',
  al: 'alize',
  ic: 'icate iciti ical',
  '': 'ful ness ative',
});
const STEP_4 = endings({
  '': 'al ance ence er ic able ible ant ement ment ent ism ate iti ous ive ize ion',
});
/** An ending that only counts after one of these letters. */
const AFTER: Record<string, string | undefined> = { ogi: 'l', li: 'cdeghkmnrt', ion: 'st' };

/** `w` with its longest ending of one step replaced, when that ending starts at `from` or later. */
function replaceEnding(w: string, from: number, { at, to }: Endings): string {
  const end = at.exec(w);
  if (!end || end.index < from) return w;
  const before = w.slice(0, end.index);
  const after = AFTER[end[0]];
  return after && !after.includes(before.slice(-1)) ? w : `${before}${to.get(end[0]) ?? ''}`;
}

/** Whether a word ends in a short syllable ("hop", "eat" does not). */
const endsShort = (w: string) => /([^aeiouy][aeiouy][^aeiouywxY]|^[aeiouy][^aeiouy])$/.test(w);

/**
 * The published Snowball stemmer "english" (Porter2, snowballstem.org/algorithms/english/stemmer.html), step by step, in the
 * edition Postgres ships. A word that holds a digit is no word for Postgres and stays as it is ("omega3s").
 */
function snowballRoot(word: string): string {
  const own = OWN_ROOT.get(word);
  if (own) return own;
  if (word.length < 3 || /\p{N}/u.test(word)) return word;
  // A "y" at the start or after a vowel is no vowel; it is written "Y" until the end.
  let w = word.replace(/^y/, 'Y').replace(/([aeiouy])y/g, '$1Y');
  /** Behind the first consonant that follows a vowel, from `from` on: an ending there may go. */
  const behind = (from: number) => {
    const syllable = /^[^aeiouy]*[aeiouy]+[^aeiouy]/.exec(w.slice(from));
    return syllable ? from + syllable[0].length : word.length;
  };
  const r1 = /^(gener|commun|arsen)/.exec(w)?.[0].length ?? behind(0);
  const r2 = behind(r1);
  // 1a: the plural.
  if (/(sses|.{2}ie[ds])$/.test(w)) w = w.slice(0, -2);
  else if (/ie[ds]$/.test(w) || /[aeiouy].*[^us]s$/.test(w)) w = w.slice(0, -1);
  if (WHOLE.test(w)) return w;
  // 1b: "ed" and "ing".
  const ed = /(eed|ed|ing)(ly)?$/.exec(w);
  if (ed?.[1] === 'eed') w = ed.index < r1 ? w : `${w.slice(0, ed.index)}ee`;
  else if (ed && /[aeiouy]/.test(w.slice(0, ed.index))) {
    w = w.slice(0, ed.index);
    if (/(at|bl|iz)$/.test(w) || (w.length === r1 && endsShort(w))) w += 'e';
    else if (/([bdfgmnprt])\1$/.test(w)) w = w.slice(0, -1);
  }
  // 1c: the last "y".
  w = w.replace(/(?<=.[^aeiouy])[yY]$/, 'i');
  w = replaceEnding(w, r1, STEP_2);
  w = replaceEnding(w, w.endsWith('ative') ? r2 : r1, STEP_3);
  w = replaceEnding(w, r2, STEP_4);
  // 5: the last "e", and the second "l".
  const last = w.length - 1;
  const goes = w.endsWith('e')
    ? last >= r2 || (last >= r1 && !endsShort(w.slice(0, -1)))
    : last >= r2 && w.endsWith('ll');
  return (goes ? w.slice(0, -1) : w).toLowerCase();
}
