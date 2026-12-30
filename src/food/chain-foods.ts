/**
 * CHAIN-FOODS-BE: the menus of Chick-fil-A, Subway and Chipotle, as each chain publishes its numbers. They lie in
 * prisma/data/chain-foods.jsonl, which comes with the release: a search that names a chain is answered from that file and
 * asks no outside service, and a food is stored as a FoodItem only when somebody logs or saves it.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Prisma, PrismaClient } from '@prisma/client';
import { sharedFoodId } from './food-brand-list';
import { foldWord, oneEditApart } from './food-spelling';
import { TRUTH_TAG_PREFIX } from './food-truth';

/** The ids the search gives a chain's food: "chain_" and its key in the file. */
export const CHAIN_ID_PREFIX = 'chain_';
/** The mark of a stored chain food. The search answers from the file, so it leaves these rows out. */
export const CHAIN_TAG = `${TRUTH_TAG_PREFIX}chain-menu`;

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
  form?: string;
  flavour?: string[];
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
  /** The dish first, then its other names. */
  names: Words[];
}

interface Menu extends ChainLine {
  joined: string[];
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

function readerOf(same: Record<string, string>) {
  const fold = (w: string) =>
    foldWord(w)
      .replace(/ie$/, 'y')
      .replace(/(ch|sh)e$/, '$1');
  const one = new Map(Object.entries(same).map(([from, to]) => [fold(from), fold(to)]));
  return (w: string) => one.get(fold(w)) ?? fold(w);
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

/** The file as the search reads it. A row without a name is a part for a meal builder; the search does not show it. */
export function readChainFoods(text: string): ChainMenus {
  const menus: Menu[] = [];
  const foods: ChainMenus['foods'] = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line) as Partial<ChainLine & ChainFood>;
    if (row.names) {
      const chain = row as ChainLine;
      const joined = chain.names.map((n) => split(n).join(''));
      menus.push({ ...chain, joined, rows: [], words: new Map() });
    } else if (row.name) {
      const menu = menus.find((m) => row.name?.startsWith(m.chain));
      if (!menu) throw new Error(`chain foods: ${row.key} names no chain`);
      const food = { ...row, chain: menu.chain } as ChainFood;
      if (foods.has(food.key)) throw new Error(`chain foods: two rows have the key ${food.key}`);
      foods.set(food.key, food);
      menu.rows.push(menuRow(food, menu));
    }
  }
  return { menus, foods };
}

/** A food's own size, found with what it counts and without. */
const sizeOf = ({ size = '' }: ChainFood) => new Set([...sizesIn(split(size)), ...split(size)]);

function menuRow(food: ChainFood, menu: Menu): MenuRow {
  const read = readerOf(menu.same);
  const wordsOf = (text: string) =>
    joinLetters(split(text.replace(menu.chain, ' '))).filter((w) => !SMALL.has(w));
  const words = (raw: string[]): Words => ({ raw, read: raw.map(read) });
  // "hashbrowns" is found as well as "hash browns".
  const pairs = (list: string[]) =>
    list.slice(1).flatMap((w, i) => (isNumber(w) || isNumber(list[i]) ? [] : [list[i] + w]));
  const name = wordsOf(food.name);
  const full = words([...name, ...pairs(name)]);
  const names = [food.dish, ...(food.also ?? [])].map((text) =>
    words(wordsOf(text).filter((w) => !isNumber(w))),
  );
  for (const { raw, read: folded } of [full, ...names])
    folded.forEach((w, i) => menu.words.has(w) || menu.words.set(w, raw[i]));
  return { food, order: menu.rows.length, size: sizeOf(food), full, names };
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

export interface ChainAnswer {
  foods: ChainFood[];
  /** The typed words with a misspelled one put right; absent when none was. */
  corrected?: string;
  /** Whether a typed number is the size of the first food ("8 count"), so it is no amount of it. */
  sized: boolean;
}

/**
 * The foods of the chain a text names, best first; null when it names none, or when its menu does not know the next typed
 * word, and then the search goes on as for any other text. The sizes of a dish stand together: the typed size first,
 * else the one the chain sells as normal.
 * FOOD-SECOND-TRY-BE: when no food holds all of the words, first the foods of the first word, then those of the next:
 * "nuggets and fries" finds both. A word after them that the menu does not know is left out ("turkey sub on wheat"), and
 * the answer says so. Not with "no" or "without", and not at Chipotle, whose name is a flavour.
 */
export function chainAnswer(
  text: string,
  { menus }: ChainMenus = chainMenus(),
): ChainAnswer | null {
  const typed = split(text);
  const found = namedChain(typed, menus);
  if (!found) return null;
  const { menu, at, many } = found;
  const read = readerOf(menu.same);
  const before = typed.slice(0, at);
  const after = typed.slice(at + many);
  // Chipotle is a flavour too: "honey chipotle wings" and "chipotle salsa" name no restaurant.
  const more = (list: string[]) =>
    list.some((w) => !SMALL.has(w) && !isNumber(w) && !SIZES[w] && !UNITS[w]);
  if (menu.flavour && more(before) && more(after)) return null;

  const rest = joinLetters([...before, ...after]);
  const wanted = sizesIn(rest);
  const asked = rest.filter(
    (w, i) =>
      !SMALL.has(w) && !isNumber(w) && !SIZES[w] && !(UNITS[w] && isNumber(rest[i - 1] ?? '')),
  );
  const last = rest[rest.length - 1] ?? '';
  const exact = Boolean(menu.flavour) || rest.some((w) => w === 'no' || w === 'without');
  const words = spelled(asked, last, menu, read, exact);
  if (!words) return null;
  const flavours = menu.flavour?.map(read) ?? [];
  if (words.list.length && words.list.every((w) => flavours.includes(read(w)))) return null;

  // The last word may be half typed: the phone searches while a person types.
  const same = (w: string, { raw, read: folded }: Words, i: number) =>
    folded[i] === read(w) || (w === last && raw[i].startsWith(w));
  const has = (name: Words, w: string) => name.raw.some((_, i) => same(w, name, i));
  // Another name of a dish counts only when it is typed whole: a "chicken burrito" is no "chicken burrito bowl".
  const wholeNames = (row: MenuRow) =>
    row.names.filter((name) =>
      name.read.every((n, i) => n === menu.form || words.list.some((w) => same(w, name, i))),
    );
  const held = new Map(
    menu.rows.map((row) => {
      const whole = wholeNames(row);
      const holds = (w: string) => has(row.full, w) || whole.some((name) => has(name, w));
      return [row, words.list.filter(holds)];
    }),
  );
  const count = (row: MenuRow) => held.get(row)?.length ?? 0;
  let rows = menu.rows.filter((row) => count(row) === words.list.length);
  // The place of the first typed word a food holds; 0 when some food holds them all.
  let from = (_: MenuRow) => 0;
  if (!rows.length && !exact) {
    from = (row) => words.list.indexOf(held.get(row)?.[0] ?? '');
    const most = new Map<number, number>();
    for (const row of menu.rows)
      most.set(from(row), Math.max(most.get(from(row)) ?? 0, count(row)));
    rows = menu.rows.filter((row) => count(row) && count(row) === most.get(from(row)));
  }
  // A number is part of a name ("5 Meat Italian") or a size.
  for (const n of wanted)
    if (!rows.some((r) => r.size.has(n)) && rows.some((r) => r.full.raw.includes(n)))
      rows = rows.filter((r) => r.full.raw.includes(n));
  if (!rows.length) return null;

  const sized = (row: MenuRow) => [...wanted].some((w) => row.size.has(w));
  const place = (row: MenuRow) => [
    from(row),
    Number(!sized(row)),
    row.food.after ?? 0,
    Number(!wholeNames(row).length),
    Number(!words.list.every((w) => has(row.names[0], w))),
    row.order,
  ];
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
  const ofDish = (row: MenuRow) => [Number(!sized(row)), Number(!row.food.normal), row.order];
  const best = [...dishes.values()]
    .sort((a, b) => inOrder(a.best, b.best))
    .flatMap((dish) => dish.rows.sort((a, b) => inOrder(ofDish(a), ofDish(b))));
  const named = found.near ? [menu.names[0]] : typed.slice(at, at + many);
  const corrected =
    found.near || words.changed
      ? [...words.readAs(before), ...named, ...words.readAs(after)].join(' ')
      : undefined;
  return {
    foods: best.map((row) => row.food),
    sized: [...wanted].some((w) => isNumber(w) && best[0].size.has(w)),
    ...(corrected !== undefined ? { corrected } : {}),
  };
}

/** The typed words as the menu spells them, without those after them it does not know; null when it knows none, or exact. */
function spelled(
  asked: string[],
  last: string,
  menu: Menu,
  read: (w: string) => string,
  exact: boolean,
) {
  const fixed = new Map<string, string>();
  const list: string[] = [];
  const known = (w: string) => menu.words.has(read(w));
  const starts = (w: string) =>
    w === last &&
    w.length >= (menu.flavour ? 3 : 1) &&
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
      const near = [...menu.words.values()].find((m) => oneEditApart(w, m));
      if (near && w.length >= (menu.flavour ? 6 : 5)) {
        fixed.set(w, near);
        list.push(near);
      } else if (exact || !list.length) return null;
      else fixed.set(w, '');
    }
  }
  // A word left out takes the small words before it along: "turkey on 9 grain wheat" is "turkey".
  const readAs = (typed: string[]) =>
    typed.reduce<string[]>((out, w) => {
      const word = fixed.get(w) ?? w;
      if (word) return [...out, word];
      const last = out.map((o) => !SMALL.has(o) && !isNumber(o)).lastIndexOf(true);
      return out.slice(0, last + 1);
    }, []);
  return { list, readAs, changed: fixed.size > 0 };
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
/** The file of this release, read once. */
export const chainMenus = (): ChainMenus =>
  (ofRelease ??= readChainFoods(fs.readFileSync(FILE, 'utf8')));
