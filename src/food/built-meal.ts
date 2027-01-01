/**
 * A meal built from a chain's menu (chain-menus.ts): which picks go together and what they add up to. The app holds the
 * same rules, so the sum under the thumb and the line in the day are the same number. No chain is named here.
 */
import {
  AMOUNTS,
  type Amount,
  type ChainMenu,
  MAIN,
  type MenuForm,
  type MenuPart,
  type MenuStart,
  NUTRIENTS,
  type Nutrient,
} from './chain-menus';

/** On every food made from a menu. The food search leaves these out: they come back by the chain's name and in the day. */
export const BUILT_TAG = 'built';

export interface MealPick {
  part: string;
  amount?: Amount;
}
export interface MealPicks {
  start: string;
  count?: number | null;
  picks: MealPick[];
}

/** One part as it was counted: its numbers times its factor. */
export type CountedPart = {
  step: string;
  part: string;
  name: string;
  amount?: Amount;
  factor: number;
} & Partial<Record<Nutrient, number>>;

export type Totals = Record<(typeof MAIN)[number], number> &
  Record<Exclude<Nutrient, (typeof MAIN)[number]>, number | null>;

export interface CountedMeal {
  start: MenuStart;
  count: number | null;
  /** In the order of the menu, each with its amount. */
  picks: Required<MealPick>[];
  parts: CountedPart[];
  totals: Totals;
  /** Parts without all four main numbers: they are not, or not wholly, in the total. */
  without: string[];
  /** "Supergreens, half chicken, half steak". */
  words: string;
}

export type RefusalReason =
  | 'start_unknown'
  | 'count'
  | 'part_unknown'
  | 'part_twice'
  | 'amount'
  | 'too_few'
  | 'too_many'
  | 'limit'
  | 'empty';

/** Picks the menu does not allow. */
export class BuiltMealRefusal extends Error {
  constructor(
    readonly reason: RefusalReason,
    readonly at: { part?: string; group?: string } = {},
  ) {
    super(reason);
  }
}

/** Half up, on the same side in spite of what a third leaves behind in a computer's numbers. */
const round = (value: number, places = 0) =>
  Math.max(0, Math.floor(value * 10 ** places + 0.5 + 1e-6) / 10 ** places);

export function countMeal(menu: ChainMenu, asked: MealPicks): CountedMeal {
  const start = menu.start.choices.find((s) => s.key === asked.start);
  if (!start) throw new BuiltMealRefusal('start_unknown');
  const count = asked.count ?? start.count?.normal ?? null;
  if (count !== null && !start.count?.choices.includes(count)) throw new BuiltMealRefusal('count');
  // Kept as a fraction until the last step: a third of 250 and a third of 50 are 100, not 99.
  const shareOf = start.count?.of ?? 1;
  const form = menu.forms[start.form];
  const open = new Map<string, Amount>();
  for (const { part, amount } of asked.picks) {
    if (open.has(part)) throw new BuiltMealRefusal('part_twice', { part });
    open.set(part, amount ?? 'normal');
  }
  if (!open.size && !start.kcal) throw new BuiltMealRefusal('empty');

  const parts: CountedPart[] = [
    counted(
      { step: menu.start.key, part: start.key, name: start.name },
      start,
      count ?? 1,
      shareOf,
    ),
  ];
  const picks: Required<MealPick>[] = [];
  const words = [count && start.count ? `${count} ${countWord(start, count)}` : start.name];
  for (const step of form.steps) {
    for (const group of step.groups) {
      const mine = group.parts.filter((p) => open.has(p.part));
      if (mine.length < group.least) throw new BuiltMealRefusal('too_few', { group: group.key });
      if (group.most !== null && mine.length > group.most)
        throw new BuiltMealRefusal('too_many', { group: group.key });
      const together = group.shared && mine.length > 1;
      const first = open.get(mine[0]?.part);
      for (const { part, amounts } of mine) {
        const amount = open.get(part) ?? 'normal';
        const offered = together
          ? (group.amounts_shared ?? group.amounts)
          : (amounts ?? group.amounts);
        if (!offered.includes(amount) || (together && amount !== first))
          throw new BuiltMealRefusal('amount', { part });
        open.delete(part);
        const row = menu.parts[part];
        const times = AMOUNTS[amount] * (step.times ?? 1) * (count ?? 1);
        const shares = (group.shared ? mine.length : 1) * shareOf;
        picks.push({ part, amount });
        parts.push(counted({ step: step.key, part, name: row.name, amount }, row, times, shares));
        words.push(spoken(row, AMOUNTS[amount] / (group.shared ? mine.length : 1)));
      }
    }
  }
  const [unknown] = open.keys();
  if (unknown !== undefined) throw new BuiltMealRefusal('part_unknown', { part: unknown });
  checkLimit(form, picks);

  const totals = Object.fromEntries(
    NUTRIENTS.map((n) => {
      const main = (MAIN as readonly string[]).includes(n);
      if (!main && parts.some((p) => p[n] === undefined)) return [n, null];
      const sum = parts.reduce((all, p) => all + (p[n] ?? 0), 0);
      return [n, round(sum, n === 'kcal' ? 0 : 2)];
    }),
  ) as Totals;
  return {
    start,
    count,
    picks,
    parts,
    totals,
    without: parts.filter(missesNumber).map((p) => p.name),
    words: words.join(', '),
  };
}

/** The chain gives no number for one of the four that make the total. */
export const missesNumber = (part: { [key: string]: unknown }) =>
  MAIN.some((n) => part[n] === undefined);

function counted(
  what: { step: string; part: string; name: string; amount?: Amount },
  row: Partial<Record<Nutrient, number>>,
  times: number,
  shares: number,
): CountedPart {
  const own: Partial<Record<Nutrient, number>> = {};
  for (const n of NUTRIENTS) {
    const value = row[n];
    if (value !== undefined) own[n] = (value * times) / shares;
  }
  return { ...what, factor: times / shares, ...own };
}

/** The picks of the limit's groups count one each, double counts two, a free one none. */
function checkLimit(form: MenuForm, picks: Required<MealPick>[]) {
  const { limit } = form;
  if (!limit) return;
  const counts = new Set(
    form.steps
      .flatMap((step) => step.groups)
      .filter((group) => limit.groups.includes(group.key))
      .flatMap((group) => group.parts.filter((p) => !p.free).map((p) => p.part)),
  );
  const many = picks
    .filter((p) => counts.has(p.part))
    .reduce((sum, p) => sum + (p.amount === 'double' ? 2 : 1), 0);
  if (many > limit.most) throw new BuiltMealRefusal('limit');
}

const countWord = (start: MenuStart, count: number) =>
  start.name
    .toLowerCase()
    .replace(start.count?.many ?? '', (many) => (count === 1 ? (start.count?.one ?? many) : many));

/** "half chicken", "double steak", "white rice", "half American". */
function spoken({ name, proper }: MenuPart, much: number): string {
  const word = much === 0.5 ? 'half ' : much === 2 ? 'double ' : '';
  return word + (proper || /^.[A-Z]/.test(name) ? name : name[0].toLowerCase() + name.slice(1));
}
