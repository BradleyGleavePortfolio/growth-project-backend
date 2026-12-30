/**
 * CHAIN-FOODS-BE: the menus of Chick-fil-A, Subway and Chipotle, as each chain publishes its numbers. They lie in
 * prisma/data/chain-foods.jsonl, which comes with the release: a search that names a chain is answered from that file and
 * asks no outside service, and a food is stored as a FoodItem only when somebody logs or saves it.
 */
import type { PrismaClient } from '@prisma/client';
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

export interface ChainMenus {
  menus: unknown[];
  foods: Map<string, ChainFood>;
}

export interface ChainAnswer {
  foods: ChainFood[];
  corrected?: string;
  sized: boolean;
}

// The tests come first: nothing below reads the file yet.
export const readChainFoods = (_text: string): ChainMenus => ({ menus: [], foods: new Map() });
export const chainMenus = (): ChainMenus => readChainFoods('');
export const chainAnswer = (_text: string, _menus?: ChainMenus): ChainAnswer | null => null;
export const chainFoodRow = ({ key, kcal, ...food }: ChainFood) => ({
  ...food,
  id: key,
  calories: kcal,
  fiber_g: 0,
  tags: [],
});
export async function storeChainFood(
  _db: Pick<PrismaClient, 'foodItem'>,
  id: string,
  _menus?: ChainMenus,
): Promise<string> {
  return id;
}
