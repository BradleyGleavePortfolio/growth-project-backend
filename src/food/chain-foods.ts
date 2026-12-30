/**
 * CHAIN-FOODS-BE: the menus of Chick-fil-A, Subway and Chipotle, as each chain publishes its numbers, and
 * (FOOD-PORTION-WORDS-BE) of McDonald's, with the numbers of USDA's own rows for its foods. They lie in
 * prisma/data/chain-foods.jsonl, which comes with the release: a search that names a chain is answered from that file and
 * asks no outside service, and a food is stored as a FoodItem only when somebody logs or saves it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';
import { describeFailure } from '../observability/log-pii';
import { sharedFoodId } from './food-brand-list';
import { foldWord, oneEditApart } from './food-spelling';
import { CHAIN_TAG } from './food-truth';

/** The ids the search gives a chain's food: "chain_" and its key in the file. */
export const CHAIN_ID_PREFIX = 'chain_';

/** One food as the file holds it; a number the chain does not give is left out there. */
export interface ChainFood {
  key: string;
  chain: string;
  name: string;
  /** The dish without its size and kind; the sizes of one dish stand together. */
  dish: string;
  /** Other names people type for the dish. */
  also?: string[];
  size?: string;
  /** The size or kind the chain sells as normal. */
  normal?: boolean;
  /** 1: another form of a dish (a wrap, a child's size), or not sold today; 2: a part of a sandwich. */
  after?: number;
  /** The row answers only a text that holds one of these words. */
  asks?: string[];
  portion: string;
  grams?: number;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  saturated_fat_g?: number;
  fiber_g?: number;
  sugar_g?: number;
  sodium_mg?: number;
  group: string;
}

interface ChainLine {
  chain: string;
  names: string[];
  same: Record<string, string>;
  /** A word people leave out of the dishes' names: "sub". */
  form?: string;
  /** Words that alone name nothing on the menu: Subway sells no "chips". */
  alone?: string[];
  /** For a chain whose name is a flavour too: only a whole dish, or one of these words, means the restaurant. */
  dishes?: string[];
  /** Dishes that name the chain without its name: "big mac". */
  signature?: string[];
}

/** The words of a name as written and as they are compared. */
interface Words {
  raw: string[];
  read: string[];
}

interface MenuRow {
  food: ChainFood;
  order: number;
  size: Set<string>;
  full: Words;
  /** What the food is without, as `leftOut` marks it. */
  without: Words;
  asks?: Words;
  /** The food's own name, with and without what follows the last comma, as `nameKey` writes it. */
  own: string[];
  /** The dish first, then its other names. */
  names: Words[];
}

interface Menu extends Omit<ChainLine, 'dishes'> {
  joined: string[];
  dishes?: Words;
  /** The dishes of `signature`, by their letters. */
  signs: Map<string, string>;
  rows: MenuRow[];
  /** Every word of the menu, folded, with one spelling of it. */
  words: Map<string, string>;
}

export interface ChainMenus {
  menus: Menu[];
  foods: Map<string, ChainFood>;
}

/** Words that say nothing about which food is meant. */
const SMALL = new Set(
  'a an and at combo for from in meal menu my n of on or order restaurant s the to w with without'.split(
    ' ',
  ),
);
/** What a number counts, as a size of the file says it: "8 count", "6 inch", "22 fl oz"; grams are never a size. */
const UNITS: Record<string, string> = Object.fromEntries(
  Object.entries({
    count: 'ct cnt count pc pcs piece pieces pk pack',
    inch: 'in inch inches',
    oz: 'oz ounce ounces',
    g: 'g gram grams',
  }).flatMap(([unit, said]) => said.split(' ').map((w) => [w, unit])),
);
const SIZES: Record<string, string> = {
  small: 'small',
  sm: 'small',
  medium: 'medium',
  med: 'medium',
  large: 'large',
  lg: 'large',
  regular: 'regular',
  footlong: 'footlong',
};

/** The words and whole numbers of a text, lower case, without accents and apostrophes. */
const split = (text: string): string[] =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/['’]s\b|\p{M}|['’]/gu, '')
    .replace(/(\d)\s*["”]/g, '$1 inch ')
    .replace(/\bf(?:oo)?t[\s-]?long\b/g, 'footlong')
    .replace(/\bsix[\s-]inch/g, '6 inch')
    .replace(/\bw\/o(?:ut)?\b/g, 'without')
    .replace(/\bfl(?:uid)?\.?\s*(?=oz|ounce)/g, '')
    .match(/\d+(?:\.\d+)?|\p{L}+/gu) ?? [];

/** Single letters that stand together are one word: "B.L.T.", "b m t". */
const joinLetters = (list: string[]): string[] => {
  const out: string[] = [];
  let run = '';
  for (const w of [...list, '']) {
    if (/^\p{L}$/u.test(w)) run += w;
    else {
      if (run) out.push(run);
      run = '';
      if (w) out.push(w);
    }
  }
  return out;
};

const isNumber = (w: string) => /^\d/.test(w);

const LEFT_OUT = '!';
const isLeftOut = (w: string) => w.startsWith(LEFT_OUT);
/** "without cheese" and "no cheese" are one word, "!cheese": it is never the cheese, on the menu or typed. */
const leftOut = (list: string[]): string[] => {
  const out: string[] = [];
  let mark = '';
  list.forEach((w, i) => {
    if (w === 'without' || (w === 'no' && i < list.length - 1)) mark = LEFT_OUT;
    else if (!mark || SMALL.has(w)) out.push(w);
    else {
      out.push(mark + w);
      mark = '';
    }
  });
  return out;
};

function readerOf(same: Record<string, string>) {
  const fold = (w: string) =>
    foldWord(w)
      .replace(/ie$/, 'y')
      .replace(/(ch|sh)e$/, '$1');
  const one = new Map(Object.entries(same).map(([from, to]) => [fold(from), fold(to)]));
  const read = (w: string): string =>
    isLeftOut(w) ? LEFT_OUT + read(w.slice(LEFT_OUT.length)) : (one.get(fold(w)) ?? fold(w));
  return read;
}

/** The sizes a list of words names: "large", and a number with what it counts ("8 count") or, bare, whatever it counts. */
function sizesIn(list: string[]): Set<string> {
  const sizes = list.flatMap((w, i) => {
    if (SIZES[w]) return [SIZES[w]];
    if (!isNumber(w)) return [];
    const unit = UNITS[list[i + 1] ?? ''];
    // Subway's 12 inches are its footlong.
    const foot = w === '12' && (!unit || unit === 'inch') ? ['footlong'] : [];
    return [unit ? `${w} ${unit}` : w, ...foot];
  });
  return new Set(sizes);
}

/**
 * The file as the search reads it. A row without a name is a part for a meal builder; the search does not show it. Throws
 * with the number of the line that cannot be read, and when a chain has no food (an empty file, or the end cut off).
 */
export function readChainFoods(text: string): ChainMenus {
  const menus: Menu[] = [];
  const foods: ChainMenus['foods'] = new Map();
  text.split('\n').forEach((line, i) => {
    if (!line) return;
    try {
      readLine(JSON.parse(line) as Partial<ChainLine & ChainFood>, menus, foods);
    } catch (err) {
      const line = i + 1;
      throw Object.assign(new Error(`line ${line}: ${(err as Error).message}`), { line });
    }
  });
  if (!menus.length || menus.some((m) => !m.rows.length)) throw new Error('a chain has no food');
  return { menus, foods };
}

function readLine(row: Partial<ChainLine & ChainFood>, menus: Menu[], foods: ChainMenus['foods']) {
  if (row.names) {
    const chain = row as ChainLine;
    const joined = chain.names.map((n) => split(n).join(''));
    const read = readerOf(chain.same);
    const dishes = chain.dishes && { raw: chain.dishes, read: chain.dishes.map(read) };
    const signs = new Map(chain.signature?.map((n) => [foldWord(split(n).join('')), n]));
    menus.push({ ...chain, joined, dishes, signs, rows: [], words: new Map() });
  } else if (row.name) {
    const menu = menus.find((m) => row.name?.startsWith(m.chain));
    if (!menu) throw new Error(`${row.key} names no chain`);
    const food = { ...row, chain: menu.chain } as ChainFood;
    if (foods.has(food.key)) throw new Error(`two rows have the key ${food.key}`);
    foods.set(food.key, food);
    menu.rows.push(menuRow(food, menu));
  }
}

/** A food's own size, found with what it counts and without. */
const sizeOf = ({ size = '' }: ChainFood) => new Set([...sizesIn(split(size)), ...split(size)]);

/** The words of a name in one order, so that two names of the same words are the same text. */
const nameKey = (list: string[], read: (w: string) => string) =>
  list
    .filter((w) => !SMALL.has(w))
    .map(read)
    .sort()
    .join(' ');

function menuRow(food: ChainFood, menu: Menu): MenuRow {
  const read = readerOf(menu.same);
  const wordsOf = (text: string) =>
    leftOut(joinLetters(split(text.replace(menu.chain, ' ')))).filter((w) => !SMALL.has(w));
  const words = (raw: string[]): Words => ({ raw, read: raw.map(read) });
  // "hashbrowns" is found as well as "hash browns".
  const pairs = (list: string[]) =>
    list
      .slice(1)
      .flatMap((w, i) => (isNumber(w) || isNumber(list[i]) || isLeftOut(w) ? [] : [list[i] + w]));
  const name = wordsOf(food.name);
  const full = words([...name, ...pairs(name)]);
  const names = [food.dish, ...(food.also ?? [])].map((text) =>
    words(wordsOf(text).filter((w) => !isNumber(w))),
  );
  for (const { raw, read: folded } of [full, ...names])
    folded.forEach((w, i) => menu.words.has(w) || menu.words.set(w, raw[i]));
  const without = words(name.filter(isLeftOut));
  const asks = food.asks && words(food.asks);
  const own = [food.name, food.name.replace(/,[^,]*$/, '')].map((n) => nameKey(wordsOf(n), read));
  return { food, order: menu.rows.length, size: sizeOf(food), full, without, asks, own, names };
}

/** Two places compared figure by figure. */
const inOrder = (a: number[], b: number[]) => {
  const i = a.findIndex((v, at) => v !== b[at]);
  return i < 0 ? 0 : a[i] - b[i];
};

/** Where the typed words name a chain: its own spelling first, then one letter wrong. */
function namedChain(typed: string[], menus: Menu[]) {
  for (const near of [false, true])
    for (const menu of menus)
      for (let many = 4; many > 0; many--)
        for (let at = 0; at + many <= typed.length; at++) {
          const run = typed.slice(at, at + many).join('');
          if (near ? oneEditApart(run, menu.joined[0]) : menu.joined.includes(run))
            return { menu, at, many, near };
        }
  return null;
}

/** Where the typed words hold a dish that names its chain ("big mac", "4 mcnuggets"), or are one with one letter wrong. */
function namedDish(typed: string[], menus: Menu[]) {
  const joined = foldWord(typed.join(''));
  for (const menu of menus)
    for (const [sign, meant] of menu.signs) {
      const isTyped = typed.some((_, i) =>
        [1, 2, 3].some((many) => sign === foldWord(typed.slice(i, i + many).join(''))),
      );
      if (isTyped) return { menu, at: 0, many: 0, near: false };
      if (oneEditApart(joined, sign)) return { meant };
    }
  return null;
}

export interface ChainAnswer {
  foods: ChainFood[];
  /** The typed words with a misspelled one put right; absent when none was. */
  corrected?: string;
  /** Whether a typed number is the size of the first food ("8 count"), so it is no amount of it. */
  sized: boolean;
}

/**
 * The foods of the chain a text names, best first; null when it names none, or when none of them holds every other typed
 * word, and then the search goes on as for any other text. The sizes of a dish stand together: the typed size first,
 * else the one the chain sells as normal. A food "without cheese" answers only a text that says so.
 */
export function chainAnswer(text: string, file: ChainMenus = chainMenus()): ChainAnswer | null {
  const { menus } = file;
  const typed = split(text);
  const found = namedChain(typed, menus) ?? namedDish(typed, menus);
  if (!found) return null;
  if ('meant' in found) {
    const answer = chainAnswer(found.meant, file);
    return answer && { ...answer, corrected: found.meant };
  }
  const { menu, at, many } = found;
  const read = readerOf(menu.same);
  const before = typed.slice(0, at);
  // "Subway Subway Club Wrap": the name of the chain, and once more as a word of the dish.
  const twice =
    typed.slice(at, at + many).join(' ') === typed.slice(at + many, at + 2 * many).join(' ');
  const after = typed.slice(at + (twice ? 2 : 1) * many);
  // Chipotle is a flavour too: "honey chipotle wings" names no restaurant.
  const more = (list: string[]) =>
    list.some((w) => !SMALL.has(w) && !isNumber(w) && !SIZES[w] && !UNITS[w]);
  // "black beans with chipotle" neither.
  const isFlavour = (more(before) && more(after)) || /^(?:with|in|of)$/.test(typed[at - 1] ?? '');
  if (menu.dishes && isFlavour) return null;

  const rest = leftOut(joinLetters([...before, ...after]));
  const wanted = sizesIn(rest);
  const asked = rest.filter(
    (w, i) =>
      !SMALL.has(w) && !isNumber(w) && !SIZES[w] && !(UNITS[w] && isNumber(rest[i - 1] ?? '')),
  );
  const last = rest[rest.length - 1] ?? '';
  const words = spelled(asked, last, menu, read);
  if (!words) return null;
  const alone = menu.alone?.map(read) ?? [];
  if (words.list.length && words.list.every((w) => alone.includes(read(w)))) return null;

  // The last word may be half typed: the phone searches while a person types.
  const same = (w: string, { raw, read: folded }: Words, i: number) =>
    folded[i] === read(w) || (w === last && raw[i].startsWith(w));
  const has = (name: Words, w: string) => name.raw.some((_, i) => same(w, name, i));
  const typedIn = (name: Words, i: number) => words.list.some((w) => same(w, name, i));
  const some = (name: Words) => name.raw.some((_, i) => typedIn(name, i));
  // Another name of a dish counts only when it is typed whole: a "chicken burrito" is no "chicken burrito bowl".
  const wholeNames = (row: MenuRow) =>
    row.names.filter((name) => name.read.every((n, i) => n === menu.form || typedIn(name, i)));
  /** The text is a name of the dish, and nothing else. */
  const exact = (row: MenuRow) =>
    wholeNames(row).some((name) => words.list.every((w) => has(name, w)));
  let rows = menu.rows.filter((row) => {
    const names = [row.full, ...wholeNames(row)];
    return (
      words.list.every((w) => names.some((name) => has(name, w))) &&
      // "no hashbrowns" says "no hash browns".
      row.without.raw.every(
        (out, i) => typedIn(row.without, i) || words.list.some((w) => w.startsWith(out)),
      ) &&
      (!row.asks || some(row.asks))
    );
  });
  const sized = (row: MenuRow) => [...wanted].some((w) => row.size.has(w));
  const own = nameKey(rest, read);
  if (words.list.length) {
    // A number is part of a name ("5 Meat Italian") or a size.
    for (const n of wanted)
      if (!rows.some((r) => r.size.has(n)) && rows.some((r) => r.full.raw.includes(n)))
        rows = rows.filter((r) => r.full.raw.includes(n));
    // Chipotle is a flavour too: "smoked chipotle" and "chipotle salsa" are no order at the restaurant.
    const nouns = menu.dishes;
    if (nouns && !some(nouns) && !rows.some((r) => exact(r) || r.own.includes(own))) return null;
  } else if (wanted.size && !rows.some(sized)) return null; // "combo 1" is on no menu
  if (!rows.length) return null;

  const place = (row: MenuRow) => {
    const names = wholeNames(row);
    const whole = (w: string) => [row.full, ...names].some((name) => name.read.includes(read(w)));
    return [
      Number(!sized(row)),
      Number(!exact(row)),
      row.food.after ?? 0,
      Number(!words.list.every(whole)),
      Number(!names.length),
      Number(!words.list.every((w) => has(row.names[0], w))),
      row.order,
    ];
  };
  const dishes = new Map<string, { best: number[]; rows: MenuRow[] }>();
  for (const row of rows) {
    const mine = place(row);
    const dish = dishes.get(row.food.dish);
    if (!dish) dishes.set(row.food.dish, { best: mine, rows: [row] });
    else {
      dish.rows.push(row);
      if (inOrder(mine, dish.best) < 0) dish.best = mine;
    }
  }
  const ofDish = (row: MenuRow) => [
    (row.own.indexOf(own) + 3) % 3, // its whole name typed, then its name to the comma, then the others
    Number(!sized(row)),
    Number(!row.food.normal),
    row.order,
  ];
  const best = [...dishes.values()]
    .sort((a, b) => inOrder(a.best, b.best))
    .flatMap((dish) => dish.rows.sort((a, b) => inOrder(ofDish(a), ofDish(b))));
  const corrected =
    found.near || words.changed
      ? [...before, ...(found.near ? [menu.names[0]] : typed.slice(at, at + many)), ...after]
          .map((w) => words.fixed.get(w) ?? w)
          .join(' ')
      : undefined;
  return {
    foods: best.map((row) => row.food),
    sized: [...wanted].some((w) => isNumber(w) && best[0].size.has(w)),
    ...(corrected !== undefined ? { corrected } : {}),
  };
}

/**
 * The typed words as the menu spells them; null when one is no word of it. A misspelled word is put right, but not for a
 * chain whose name is a flavour too: "creamy chipotle" is no sour cream.
 */
function spelled(asked: string[], last: string, menu: Menu, read: (w: string) => string) {
  const fixed = new Map<string, string>();
  const list: string[] = [];
  const known = (w: string) => menu.words.has(read(w));
  const starts = (w: string) =>
    w === last &&
    w.length >= (menu.dishes ? 3 : 1) &&
    [...menu.words.values()].some((m) => m.startsWith(w));
  for (let i = 0; i < asked.length; i++) {
    const w = asked[i];
    const pair = w + (asked[i + 1] ?? '');
    if (known(w)) list.push(w);
    else if (asked[i + 1] && known(pair)) {
      list.push(pair);
      i++;
    } else if (starts(w)) list.push(w);
    else {
      const near = [...menu.words.values()].find(
        (m) => isLeftOut(m) === isLeftOut(w) && oneEditApart(w, m),
      );
      if (!near || menu.dishes || w.length < 5) return null;
      fixed.set(w.replace(LEFT_OUT, ''), near.replace(LEFT_OUT, ''));
      list.push(near);
    }
  }
  return { list, fixed, changed: fixed.size > 0 };
}

/**
 * A chain's food as it is stored, and as the search reads it: the chain's own numbers for its own portion (PER_SERVING).
 * Without a weight serving_size_grams is 0, as for a custom food nobody weighed; any other number the chain does not give
 * is null. The id comes from the numbers, so a changed number is a new row and a meal already logged keeps its own.
 */
export function chainFoodRow(food: ChainFood) {
  const row = {
    name: food.name,
    brand_or_restaurant: food.chain,
    category: 'restaurant' as const,
    serving_description: food.grams ? `${food.portion} (${food.grams} g)` : food.portion,
    serving_size_grams: food.grams ?? 0,
    nutrient_basis: 'PER_SERVING' as const,
    calories: food.kcal,
    protein_g: food.protein_g,
    carbs_g: food.carbs_g,
    fat_g: food.fat_g,
    saturated_fat_g: food.saturated_fat_g ?? null,
    fiber_g: food.fiber_g ?? null,
    sugar_g: food.sugar_g ?? null,
    sodium_mg: food.sodium_mg ?? null,
    tags: [CHAIN_TAG, `chain:${food.key}`, `category:${food.group}`],
    search_aliases: [],
    image_url: null,
  } satisfies Prisma.FoodItemCreateManyInput;
  return { id: sharedFoodId(`chain:${food.key}:${JSON.stringify(row)}`), ...row };
}

/** The stored row's id for a chain's food, stored now when nobody has logged it yet; two saves at once store one row. */
export async function storeChainFood(
  db: Pick<PrismaClient, 'foodItem'>,
  id: string,
  { foods }: ChainMenus = chainMenus(),
): Promise<string> {
  const food = foods.get(id.slice(CHAIN_ID_PREFIX.length));
  if (!food) throw new Error(`FoodItem ${id} not found`);
  const row = chainFoodRow(food);
  await db.foodItem.createMany({ data: [row], skipDuplicates: true });
  return row.id;
}

const FILE = path.resolve(__dirname, '..', '..', 'prisma', 'data', 'chain-foods.jsonl');
let ofRelease: ChainMenus | undefined;
/**
 * The file of this release, read once. A file that cannot be read never stops the server or a search: the error log names
 * the line, the menus are empty, and a text that names a chain is searched like any other.
 */
export function chainMenus(): ChainMenus {
  if (ofRelease) return ofRelease;
  try {
    ofRelease = readChainFoods(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    ofRelease = { menus: [], foods: new Map() };
    const at = (err as { line?: number }).line;
    new Logger('ChainFoods').error(
      `prisma/data/chain-foods.jsonl cannot be read${at ? ` at line ${at}` : ''}, the restaurant menus are off: ${describeFailure(err)}`,
    );
  }
  return ofRelease;
}
