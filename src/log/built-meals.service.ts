import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type BuiltMeal, type FoodItem, Prisma } from '@prisma/client';
import { ClientAIContextService } from '../ai/client-ai-context.service';
import {
  BUILT_TAG,
  BuiltMealRefusal,
  type CountedMeal,
  countMeal,
  missesNumber,
} from '../food/built-meal';
import { chainMenuFiles } from '../food/chain-menus';
import { PrismaService } from '../prisma.service';
import type { BuiltMealDto, LogBuiltMealDto } from './built-meals.dto';
import { LogService } from './log.service';

/** pg_advisory_xact_lock namespace, one save at a time per client, so that two at once share one row: ASCII 'bilt'. */
const LOCK_NS_BUILT_MEAL = 0x62696c74;

const LINE = { food_item: { include: { built_meal: true } } } as const;
type Line = Prisma.LoggedFoodEntryGetPayload<{ include: typeof LINE }>;
type Built = BuiltMeal & { food_item: FoodItem };

const notFound = (code: string) =>
  new NotFoundException({ error: 'not_found', code: `foods.built.${code}` });

/**
 * Meals a client builds step by step from a chain's menu (src/food/chain-menus.ts). A meal is one private food and one
 * line in the day, written by LogService like every other food, and a row of built_meals with what it is made of. The
 * sum is always worked out here, from the menu of this release. Every query is scoped to the signed-in client; another
 * person's row reads as not found.
 */
@Injectable()
export class BuiltMealsService {
  constructor(
    private prisma: PrismaService,
    private log: LogService,
    private aiContext: ClientAIContextService,
  ) {}

  /** One line in the day. The same key again answers with the stored line, whatever the menu says by then. */
  async add(userId: string, data: LogBuiltMealDto, onResend?: () => void) {
    const { client_uuid } = data;
    if (!client_uuid) throw new BadRequestException(['client_uuid should not be empty']);
    const stored = await this.prisma.loggedFoodEntry.findUnique({
      where: { client_uuid },
      select: { id: true, user_id: true },
    });
    if (stored) {
      if (stored.user_id !== userId) throw notFound('not_found');
      onResend?.();
      return this.line(userId, stored.id);
    }
    const { food_item_id } = await this.keep(userId, data);
    const { date, meal_type, plan_slot_id, fills_usual_meal } = data;
    const entry = await this.log.logFood(
      userId,
      { date, meal_type, food_item_id, client_uuid, plan_slot_id, fills_usual_meal },
      onResend,
    );
    return this.line(userId, entry.id);
  }

  /** Another meal on the same line; its day, its meal of the day, its photo and how much of it was eaten stay. */
  async change(userId: string, entryId: string, data: BuiltMealDto) {
    const own = { id: entryId, user_id: userId, food_item: { built_meal: { isNot: null } } };
    if (!(await this.prisma.loggedFoodEntry.count({ where: own }))) throw notFound('not_found');
    const { food_item_id } = await this.keep(userId, data);
    await this.prisma.loggedFoodEntry.updateMany({
      where: { id: entryId, user_id: userId },
      data: { food_item_id },
    });
    this.aiContext.invalidateForUser(userId);
    return this.line(userId, entryId);
  }

  async one(userId: string, foodItemId: string) {
    const row = await this.prisma.builtMeal.findFirst({
      where: { user_id: userId, food_item_id: foodItemId },
      include: { food_item: true },
    });
    if (!row) throw notFound('not_found');
    return shown(row);
  }

  /**
   * "Your usual at ...", one for each chain at most, with the day it was last logged. `no_usual`: the chains where this
   * client turned it off. A phone that reads the field knows that `usual: false` is understood here.
   */
  async usuals(userId: string) {
    const chains = await this.prisma.builtMeal.groupBy({
      by: ['chain'],
      where: { user_id: userId },
      orderBy: { chain: 'asc' },
    });
    const rows = await this.prisma.builtMeal.findMany({
      where: { user_id: userId, usual: true },
      include: {
        food_item: {
          include: {
            log_entries: {
              where: { user_id: userId },
              orderBy: [{ date: 'desc' }, { logged_at: 'desc' }],
              take: 1,
              select: { date: true, meal_type: true },
            },
          },
        },
      },
      orderBy: { chain: 'asc' },
    });
    return {
      usuals: rows.map((row) => {
        const [last] = row.food_item.log_entries;
        return {
          ...shown(row),
          last: last
            ? { date: last.date.toISOString().slice(0, 10), meal_type: last.meal_type }
            : null,
        };
      }),
      no_usual: chains
        .map(({ chain }) => chain)
        .filter((chain) => !rows.some((row) => row.chain === chain)),
    };
  }

  /** The food and the row of these picks: the ones that stand there already, or new ones. */
  private async keep(userId: string, data: BuiltMealDto): Promise<BuiltMeal> {
    const menu = chainMenuFiles().get(data.chain);
    if (!menu) throw notFound('chain_unknown');
    const meal = counted(() => countMeal(menu, data));
    const { start, count, picks, parts, totals } = meal;
    const same_as = createHash('sha256')
      .update(JSON.stringify([menu.key, start.key, start.line, count, parts]))
      .digest('hex');
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_BUILT_MEAL}::int4, hashtext(${userId}))`;
      const key = { user_id_same_as: { user_id: userId, same_as } };
      const row =
        (await tx.builtMeal.findUnique({ where: key })) ??
        (await tx.builtMeal.create({
          data: {
            user: { connect: { id: userId } },
            food_item: {
              create: {
                name: start.line,
                brand_or_restaurant: menu.name,
                category: 'restaurant',
                serving_description: meal.words,
                serving_size_grams: totals.grams ?? 0,
                nutrient_basis: 'PER_SERVING',
                calories: totals.kcal,
                protein_g: totals.protein_g,
                carbs_g: totals.carbs_g,
                fat_g: totals.fat_g,
                fiber_g: totals.fiber_g,
                sugar_g: totals.sugar_g,
                saturated_fat_g: totals.saturated_fat_g,
                sodium_mg: totals.sodium_mg,
                tags: [BUILT_TAG, `${BUILT_TAG}:${menu.key}`],
                search_aliases: [],
                created_by: { connect: { id: userId } },
              },
            },
            chain: menu.key,
            menu_version: menu.version,
            same_as,
            start: start.key,
            count,
            picks,
            parts,
          },
        }));
      const at = { user_id: userId, chain: menu.key, usual: true };
      if (data.usual === false) {
        // By its picks: with the numbers of an older menu the same meal is another row.
        await tx.builtMeal.updateMany({
          where: { ...at, start: start.key, count, picks: { equals: picks } },
          data: { usual: false },
        });
        return row;
      }
      // Nothing said: the first meal at a chain is its usual, and so is the next one when no line of the usual is left.
      const logged = { food_item: { log_entries: { some: { user_id: userId } } } };
      const other = { ...at, id: { not: row.id }, ...(data.usual ? {} : logged) };
      if (row.usual || (!data.usual && (await tx.builtMeal.count({ where: other })))) return row;
      await tx.builtMeal.updateMany({ where: at, data: { usual: false } });
      return tx.builtMeal.update({ where: { id: row.id }, data: { usual: true } });
    });
  }

  private async line(userId: string, entryId: string) {
    const found: Line | null = await this.prisma.loggedFoodEntry.findFirst({
      where: { id: entryId, user_id: userId },
      include: LINE,
    });
    if (!found) throw notFound('not_found');
    const {
      food_item: { built_meal, ...food_item },
      ...entry
    } = found;
    return {
      entry: { ...entry, food_item },
      built: built_meal && shown({ ...built_meal, food_item }),
    };
  }
}

/** A refusal of the menu's rules, as the phone reads it. */
function counted(count: () => CountedMeal): CountedMeal {
  try {
    return count();
  } catch (err) {
    if (!(err instanceof BuiltMealRefusal)) throw err;
    throw new UnprocessableEntityException({
      error: 'built_meal_refused',
      code: `foods.built.${err.reason}`,
      ...err.at,
    });
  }
}

const isPart = (part: Prisma.JsonValue): part is Prisma.JsonObject =>
  part !== null && typeof part === 'object' && !Array.isArray(part);

/** A built meal as the phone opens it: the food's numbers, and the parts as they were when it was first saved. */
function shown({ food_item, ...row }: Built) {
  const parts = (Array.isArray(row.parts) ? row.parts : []).filter(isPart);
  return {
    food_item_id: food_item.id,
    chain: row.chain,
    chain_name: food_item.brand_or_restaurant,
    name: food_item.name,
    words: food_item.serving_description,
    version: row.menu_version,
    start: row.start,
    count: row.count,
    picks: row.picks,
    parts,
    kcal: food_item.calories,
    protein_g: food_item.protein_g,
    carbs_g: food_item.carbs_g,
    fat_g: food_item.fat_g,
    without: parts.filter(missesNumber).map((part) => part.name),
    usual: row.usual,
  };
}
