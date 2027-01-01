/**
 * The menus a client builds a meal from, step by step: Chipotle, Subway and Chick-fil-A with the numbers each chain
 * publishes. They lie in prisma/data/chain-menus/<key>.json and come with the release; nothing of them is in the
 * database. A new chain or number is a new file, never an app update: the app knows the rules below and no chain.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Logger } from '@nestjs/common';
import { describeFailure } from '../observability/log-pii';

/** How much of its portion a part was: times 1/2, 1 or 2. */
export const AMOUNTS = { half: 0.5, normal: 1, double: 2 } as const;
export type Amount = keyof typeof AMOUNTS;

/** The numbers every total holds. */
export const MAIN = ['kcal', 'protein_g', 'carbs_g', 'fat_g'] as const;
export const NUTRIENTS = [
  ...MAIN,
  'fiber_g',
  'sugar_g',
  'saturated_fat_g',
  'sodium_mg',
  'grams',
] as const;
export type Nutrient = (typeof NUTRIENTS)[number];
/** A number that is left out is not given by the chain, never 0; a part that takes something away is below 0. */
type Numbers = Partial<Record<Nutrient, number>>;

export interface MenuPart extends Numbers {
  name: string;
  /** The name keeps its capital in the middle of a sentence. */
  proper?: true;
  kind: string;
  /** The key of the drawing, when it is not the part's own. */
  art?: string;
  portion?: { n: number; unit: string };
  /** No longer sold: not offered, and still counted in a meal that holds it. */
  off?: true;
}

/** A pick of the first step: what the meal starts from. */
export interface MenuStart extends Numbers {
  key: string;
  name: string;
  portion: string;
  kind: string;
  /** "Your bowl". */
  noun: string;
  /** The name of the meal in the day: "Chipotle bowl". */
  line: string;
  /** The steps that follow. */
  form: string;
  /** Tacos: the numbers are for `of` of them, and every part is shared by them. */
  count?: { one: string; many: string; choices: number[]; normal: number; of: number };
}

export interface MenuGroup {
  key: string;
  /** How many different parts it needs and takes; null: as many as wanted. */
  least: number;
  most: number | null;
  /** All picks share one portion, with one amount for all of them. */
  shared?: true;
  amounts: Amount[];
  /** What a shared group offers from the second pick on. */
  amounts_shared?: Amount[];
  /** The words of the switch that takes every part. */
  all?: string;
  /** `free` does not count towards the form's limit. */
  parts: { part: string; amounts?: Amount[]; free?: true }[];
}

export interface MenuStep {
  key: string;
  title: string;
  short: string;
  /** The words for no pick; a step without them cannot be skipped. */
  none?: string;
  layout: 'rows' | 'trays';
  /** Every part of the step counts so often: a footlong is two portions. */
  times?: number;
  /** What the finished meal comes with: the parts are swaps, their numbers the difference. */
  comes_with?: string;
  groups: MenuGroup[];
}

export interface MenuForm {
  /** The picks of these groups count together; double counts two. */
  limit?: { most: number; groups: string[] };
  steps: MenuStep[];
}

export interface ChainMenu {
  key: string;
  name: string;
  /** Other spellings people type. */
  also: string[];
  /** The day the numbers were read and a check sum of the file: another file is another version. */
  version: string;
  source: { words: string; url: string; read_on: string; dated?: string };
  start: { key: string; title: string; short: string; choices: MenuStart[] };
  forms: Record<string, MenuForm>;
  parts: Record<string, MenuPart>;
}

/** Calories may sit this far from 4, 4 and 9 a gram: 15%, or 15 kcal where the chain's own rounding does it. */
const ENERGY_SHARE = 0.15;
const ENERGY_KCAL = 15;
/** A meal with everything taken off may come out this far below nothing, by the chain's rounding. */
const ROUNDING = 1;

/** One menu from its file's text. A wrong file is refused with what is wrong in it. */
export function readChainMenu(text: string): ChainMenu {
  const menu = JSON.parse(text) as Omit<ChainMenu, 'version'>;
  const must = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`${menu.key ?? 'menu'}: ${what}`);
  };
  // A key written twice is lost by JSON.parse without a word, so the text is compared with what was read of it.
  must(
    text.replace(/("(?:[^"\\]|\\.)*")|\s+/g, '$1') === JSON.stringify(menu),
    'a key stands twice, or a number is not written plainly',
  );
  must(/^[a-z0-9-]+$/.test(menu.key) && menu.name, 'no key or name');
  must(
    /^https:\/\//.test(menu.source?.url) &&
      menu.source.words &&
      /^\d{4}-\d{2}-\d{2}$/.test(menu.source.read_on),
    'no source',
  );

  const numbers = (row: Numbers, name: string, below: boolean) => {
    for (const n of NUTRIENTS) {
      const value = row[n];
      if (value === undefined) continue;
      must(Number.isFinite(value), `${name}: ${n} is no number`);
      must(below || value >= 0, `${name}: ${n} is below 0 and the part takes nothing away`);
    }
    const [kcal, protein, carbs, fat] = MAIN.map((n) => row[n]);
    if (kcal === undefined || protein === undefined || carbs === undefined || fat === undefined)
      return;
    const off = Math.abs(4 * protein + 4 * carbs + 9 * fat - kcal);
    must(
      off <= Math.max(ENERGY_KCAL, ENERGY_SHARE * Math.abs(kcal)),
      `${name}: the calories do not fit the grams`,
    );
  };

  const used = new Set<string>();
  const lowest = new Map<string, Record<(typeof MAIN)[number], number>>();
  for (const [formKey, form] of Object.entries(menu.forms)) {
    const inForm = new Set<string>();
    const groups = form.steps.flatMap((step) => step.groups);
    const low = { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
    for (const step of form.steps) {
      for (const group of step.groups) {
        const at = `${formKey}/${group.key}`;
        const offers = [
          group.amounts,
          group.amounts_shared ?? group.amounts,
          ...group.parts.flatMap((p) => (p.amounts ? [p.amounts] : [])),
        ];
        must(
          offers.every((o) => o.includes('normal') && o.every((a) => a in AMOUNTS)),
          `${at}: an amount that is not known, or no normal`,
        );
        must(
          group.least >= 0 && (group.most === null || group.most >= Math.max(1, group.least)),
          `${at}: least and most do not fit`,
        );
        must(group.least > 0 || step.none, `${at}: no words for nothing picked`);
        const taken: Record<string, number[]> = { kcal: [], protein_g: [], carbs_g: [], fat_g: [] };
        for (const { part } of group.parts) {
          const row = menu.parts[part];
          must(row?.name && row.kind, `${at}: ${part} is not among the parts`);
          must(!inForm.has(part), `${formKey}: ${part} stands there twice`);
          inForm.add(part);
          used.add(part);
          numbers(row, part, row.kind === 'none' || step.comes_with !== undefined);
          for (const n of MAIN) taken[n].push(Math.min(0, row[n] ?? 0));
        }
        for (const n of MAIN)
          low[n] += taken[n]
            .sort((a, b) => a - b)
            .slice(0, group.most ?? undefined)
            .reduce((sum, v) => sum + v, 0);
      }
    }
    must(
      (form.limit?.groups ?? []).every((key) => groups.some((g) => g.key === key)),
      `${formKey}: the limit names a group that is not there`,
    );
    lowest.set(formKey, low);
  }
  for (const part of Object.keys(menu.parts)) must(used.has(part), `${part} stands in no step`);
  const starts = menu.start.choices;
  must(new Set(starts.map((s) => s.key)).size === starts.length, 'a start stands there twice');
  for (const start of starts) {
    const low = lowest.get(start.form);
    must(low && start.line && start.noun, `${start.key}: no steps, line or noun`);
    must(!start.count || start.count.choices.includes(start.count.normal), `${start.key}: count`);
    numbers(start, start.key, false);
    for (const n of MAIN)
      must(
        (start[n] ?? 0) + (low?.[n] ?? 0) >= -ROUNDING,
        `${start.key}: ${n} goes below 0 when everything is taken off`,
      );
  }

  const sum = createHash('sha256').update(text).digest('hex').slice(0, 8);
  const { key, name, also, ...rest } = menu;
  return { key, name, also, version: `${menu.source.read_on}-${sum}`, ...rest };
}

const DIR = path.resolve(__dirname, '..', '..', 'prisma', 'data', 'chain-menus');
/** The chains, in the order of the index. */
const KEYS = ['chick-fil-a', 'chipotle', 'subway'];
let ofRelease: Map<string, ChainMenu> | undefined;

/**
 * The menus of this release, read once. A file that is wrong never stops the server: the error log names it, and that
 * chain is not in the index. The tests refuse such a file before it gets here.
 */
export function chainMenuFiles(): Map<string, ChainMenu> {
  if (ofRelease) return ofRelease;
  ofRelease = new Map();
  for (const key of KEYS) {
    try {
      ofRelease.set(key, readChainMenu(fs.readFileSync(path.join(DIR, `${key}.json`), 'utf8')));
    } catch (err) {
      new Logger('ChainMenus').error(
        `prisma/data/chain-menus/${key}.json cannot be used, its menu is off: ${describeFailure(err)}`,
      );
    }
  }
  return ofRelease;
}

/** What the app keeps: the names it compares with the typed letters, and the version of each menu. */
export const chainIndex = () => ({
  chains: [...chainMenuFiles().values()].map(({ key, name, also, version }) => ({
    key,
    name,
    also,
    numbers: true,
    version,
  })),
});
