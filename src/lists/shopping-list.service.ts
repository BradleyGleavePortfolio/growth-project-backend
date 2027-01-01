import { BadRequestException, Injectable } from '@nestjs/common';
import type { ListItem, Prisma, ShoppingPlanMark } from '@prisma/client';
import { closedPieces } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { inForceWhere, planDay } from '../real-meal-plans/meal-plan-notice';
import { localDateKey } from '../real-meal-plans/plan-swaps';
import { loadViewerAllergens } from '../recipes/allergens';
import {
  hiddenForAllergens,
  linkedRecipesWhere,
  recipeHiddenForAllergens,
  recipeNotFound,
  type RecipeViewer,
  visibleRecipesWhere,
} from '../recipes/recipe-access';
import type { ShoppingListChangeDto } from './shopping-list.dto';
import {
  dayAfter,
  linesNotOpen,
  marked,
  mealFoods,
  mealPart,
  partOf,
  planId,
  type PlanPart,
  readPlanId,
  recipeLines,
  rowFood,
  type ShopFood,
  shownOf,
  UNTOUCHED,
  WHOLE,
  windowFrom,
} from './shopping-list';

const DAY_MS = 86_400_000;
/** pg_advisory_xact_lock namespace, one change of a client's list at a time: ASCII 'shop'. */
const LOCK_NS_SHOPPING_LIST = 0x73686f70;

/** A row a phone saved from a planned meal was bought for that meal: a recipe the client chooses does not count it. */
const OPEN_OF_RECIPE = { is_checked: false, source_plan_slot_id: null };
const RECIPE_FIELDS = { id: true, title: true, servings: true, ingredients: true } as const;

/** `part`: what a mark of the meal, or of one of its foods, is for. */
interface PlannedMeal extends PlanPart {
  slot_label: string;
  name: string;
  recipe_id: string | null;
  servings: number | null;
  foods: { part: string; food: ShopFood }[];
}

const keyOf = ({ day, slot_id, part }: PlanPart) => JSON.stringify([day, slot_id, part]);
const markKey = ({ day, ...mark }: ShoppingPlanMark) =>
  keyOf({ ...mark, day: day.toISOString().slice(0, 10) });

/** One line to buy and why it is there: a planned meal, a chosen recipe, or (neither) what the client typed. */
export interface ShoppingItem extends ShopFood {
  id: string;
  is_checked: boolean;
  meal_id: string | null;
  recipe_id: string | null;
  added_at: Date | null;
}

@Injectable()
export class ShoppingListService {
  constructor(private readonly prisma: PrismaService) {}

  async list(viewer: RecipeViewer, asked?: string) {
    const date = asked ?? (await this.today(viewer.id));
    if (!daysAround().includes(date)) {
      throw new BadRequestException({
        code: 'SHOPPING_LIST_DAY',
        error: 'SHOPPING_LIST_DAY',
        message: 'We could not open your list for this day. Check the date on your phone.',
      });
    }
    await this.prisma.$transaction(this.sweep(viewer.id));
    const days = windowFrom(date);
    const [meals, marks, rows] = await Promise.all([
      this.planned(viewer, days),
      this.prisma.shoppingPlanMark.findMany({
        where: { user_id: viewer.id, day: { in: days.map((day) => new Date(day)) } },
      }),
      this.prisma.listItem.findMany({
        where: { user_id: viewer.id, off_at: null },
        orderBy: [{ added_at: 'desc' }, { id: 'asc' }],
      }),
    ]);
    const byPart = new Map(marks.map((mark) => [markKey(mark), mark]));
    const markOf = (part: PlanPart) => byPart.get(keyOf(part)) ?? UNTOUCHED;
    const shown = meals.map((meal) => ({
      meal,
      id: planId(meal.day, meal.slot_id, meal.part, WHOLE),
      off: markOf(meal).off_to > 0,
    }));
    const planFood = shown.flatMap(({ meal: { day, slot_id, foods }, id: meal_id, off }) =>
      (off ? [] : foods).flatMap(({ part, food }) =>
        shownOf(food, markOf({ day, slot_id, part })).map(
          ({ piece, is_checked, food: shownFood }): ShoppingItem => ({
            id: planId(day, slot_id, part, piece),
            ...shownFood,
            is_checked,
            meal_id,
            recipe_id: null,
            added_at: null,
          }),
        ),
      ),
    );
    const saved = rows.filter(notOf(meals));
    const recipes = await this.recipesOf(viewer, saved);
    return {
      date,
      meals: shown.map(({ meal, id, off }) => ({
        id,
        day: meal.day,
        slot_label: meal.slot_label,
        name: meal.name,
        recipe_id: meal.recipe_id,
        servings: meal.servings,
        off,
      })),
      recipes: recipes.map(({ lines: _lines, ...recipe }) => recipe),
      items: [
        ...planFood,
        ...saved.map((row) =>
          rowItem(row, recipes.find(({ id }) => id === row.source_recipe_id)?.lines),
        ),
      ],
    };
  }

  /**
   * One call for ticks, "Take off", "Clear checked" and Undo. The ids of saved rows and of planned food never look
   * alike (planId). An id that is not on the caller's list is left out in silence: a phone may send from the shop
   * what the coach or the client changed in the meantime.
   */
  async change(viewer: RecipeViewer, { ids, is_checked, off }: ShoppingListChangeDto) {
    const asked = new Set(ids);
    const parts = await this.partsOnPlan(viewer, asked);
    const row = {
      ...(is_checked !== undefined && { is_checked }),
      ...(off !== undefined && { off_at: off ? new Date() : null }),
    };
    return this.prisma.$transaction(async (tx) => {
      await this.begin(tx, viewer.id);
      const rows = await tx.listItem.updateMany({
        where: { id: { in: [...asked] }, user_id: viewer.id },
        data: row,
      });
      const slots = await this.holdSlots(tx, parts);
      const held = parts.filter((part) => slots.has(part.slot_id)).sort((a, b) => a.from - b.from);
      if (held.length > 0) {
        const keys = [...new Map(held.map((part) => [keyOf(part), part])).values()].map(
          ({ day, slot_id, part }) => ({ day: new Date(day), slot_id, part }),
        );
        const where = { user_id: viewer.id, OR: keys };
        const was = await tx.shoppingPlanMark.findMany({ where });
        const marks = new Map(was.map((mark) => [markKey(mark), mark]));
        for (const { from, to, day, slot_id, part } of held) {
          const key = keyOf({ day, slot_id, part });
          const now = marked(marks.get(key) ?? UNTOUCHED, { from, to }, { is_checked, off });
          marks.set(key, { user_id: viewer.id, day: new Date(day), slot_id, part, ...now });
        }
        await tx.shoppingPlanMark.deleteMany({ where });
        await tx.shoppingPlanMark.createMany({
          data: [...marks.values()].filter((mark) => mark.checked_to > 0 || mark.off_to > 0),
        });
      }
      return { changed: rows.count + held.length };
    });
  }

  /** Adds the foods of the recipe that do not stand open: what is ticked was bought for the last time. */
  async putRecipe(viewer: RecipeViewer, id: string) {
    const recipe = await this.prisma.recipe.findFirst({
      where: { AND: [{ id }, visibleRecipesWhere(viewer)] },
      select: { ...RECIPE_FIELDS, created_by_id: true, allergens: true },
    });
    if (!recipe) throw recipeNotFound();
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    if (hiddenForAllergens(recipe, viewer, avoid)) throw recipeHiddenForAllergens();
    return this.prisma.$transaction(async (tx) => {
      await this.begin(tx, viewer.id);
      const open = await tx.listItem.findMany({
        where: { user_id: viewer.id, source_recipe_id: id, off_at: null, ...OPEN_OF_RECIPE },
      });
      // The lines as they stand, as a phone of today saves them: it can read and show them too.
      const { count } = await tx.listItem.createMany({
        data: linesNotOpen(recipeLines(recipe), open).map((name) => ({
          user_id: viewer.id,
          list_type: 'grocery' as const,
          name,
          source_recipe_id: id,
        })),
      });
      return { added: count };
    });
  }

  /** The day it is for this client; a phone sends its own. */
  private async today(userId: string): Promise<string> {
    return localDateKey(new Date(), (await resolveRecipientTimeZone(this.prisma, userId)) ?? 'UTC');
  }

  /** First in every change: one at a time for each person, so that two phones lose nothing, and the sweep. */
  private async begin(tx: Prisma.TransactionClient, userId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_SHOPPING_LIST}::int4, hashtext(${userId}))`;
    for (const swept of this.sweep(userId, tx)) await swept;
  }

  /**
   * What no Undo can bring back goes for good, when its owner's list is read or changed: a row that was taken off more
   * than a day ago, and the marks of days that are over everywhere. Nothing that is off for a day to come.
   */
  private sweep(user_id: string, db: Prisma.TransactionClient = this.prisma) {
    return [
      db.listItem.deleteMany({ where: { user_id, off_at: { lt: new Date(Date.now() - DAY_MS) } } }),
      db.shoppingPlanMark.deleteMany({
        where: { user_id, day: { lt: new Date(daysAround()[0]) } },
      }),
    ];
  }

  /**
   * Every meal of the plans in force on each of these days, as GET /me/meal-plan/today names them for one day, with
   * its food. A meal that brings no food is left out. A recipe counts only where that read shows it too: on a plan of
   * the client's own coach, and only one the client can open.
   */
  private async planned(viewer: RecipeViewer, days: string[]): Promise<PlannedMeal[]> {
    const { ids: closed } = await closedPieces(this.prisma, viewer.id);
    const assignments = await this.prisma.dailyMealPlanAssignment.findMany({
      where: inForceWhere(viewer.id, planDay(days[0]), closed, planDay(days[days.length - 1])),
      orderBy: { starts_on: 'desc' },
      select: {
        starts_on: true,
        ends_on: true,
        daily_meal_plan: {
          select: {
            coach_id: true,
            slots: {
              orderBy: [{ slot_label: 'asc' }, { order: 'asc' }],
              select: {
                id: true,
                slot_label: true,
                meal_template: { select: { name: true, items: true, recipe_id: true } },
              },
            },
          },
        },
      },
    });
    const own = assignments.filter((a) => a.daily_meal_plan.coach_id === viewer.coach_id);
    const recipes = await this.planRecipes(
      viewer,
      own.flatMap((a) => a.daily_meal_plan.slots.flatMap((s) => s.meal_template.recipe_id ?? [])),
    );
    // A plan given twice brings its meals once a day.
    const meals = new Map<string, PlannedMeal>();
    for (const day of days) {
      const on = planDay(day);
      for (const { starts_on, ends_on, daily_meal_plan: plan } of assignments) {
        if (starts_on > on || (ends_on !== null && ends_on < on)) continue;
        for (const { id: slot_id, slot_label, meal_template: meal } of plan.slots) {
          const recipe =
            (plan.coach_id === viewer.coach_id && recipes.get(meal.recipe_id ?? '')) || null;
          const { servings, foods } = mealFoods(meal, recipe);
          if (foods.length === 0) continue;
          const part = mealPart(meal.name);
          const seen = new Map<string, number>();
          meals.set(keyOf({ day, slot_id, part }), {
            day,
            slot_id,
            part,
            slot_label,
            name: meal.name,
            recipe_id: recipe?.id ?? null,
            servings,
            foods: foods.map((food) => {
              const nth = seen.get(partOf(food, 0)) ?? 0;
              seen.set(partOf(food, 0), nth + 1);
              return { part: partOf(food, nth), food };
            }),
          });
        }
      }
    }
    return [...meals.values()];
  }

  private async planRecipes(viewer: RecipeViewer, ids: string[]) {
    if (viewer.coach_id === null || ids.length === 0) return new Map<string, never>();
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    const recipes = await this.prisma.recipe.findMany({
      where: {
        AND: [
          { id: { in: [...new Set(ids)] } },
          linkedRecipesWhere(viewer.coach_id),
          visibleRecipesWhere(viewer, avoid),
        ],
      },
      select: RECIPE_FIELDS,
    });
    return new Map(recipes.map((recipe) => [recipe.id, recipe]));
  }

  /**
   * Of these ids, the planned meals and foods that are on the caller's plan on a day some phone may show now, in
   * whatever amount: a tick that comes late names the amount of its time.
   */
  private async partsOnPlan(viewer: RecipeViewer, asked: ReadonlySet<string>) {
    const parts = [...asked].flatMap((id) => readPlanId(id) ?? []);
    const named = new Set(parts.map((part) => part.day));
    const [first, , last] = daysAround();
    const days = [first, ...windowFrom(dayAfter(first, 1)), dayAfter(last, 6)].filter((day) =>
      named.has(day),
    );
    if (days.length === 0) return [];
    const onPlan = new Set(
      (await this.planned(viewer, days)).flatMap(({ day, slot_id, part, foods }) =>
        [part, ...foods.map((food) => food.part)].map((one) => keyOf({ day, slot_id, part: one })),
      ),
    );
    return parts.filter((part) => onPlan.has(keyOf(part)));
  }

  /** The slots that still stand, held until the marks are written: a coach may be taking a meal off the plan. */
  private async holdSlots(tx: Prisma.TransactionClient, parts: { slot_id: string }[]) {
    if (parts.length === 0) return new Set<string>();
    const ids = [...new Set(parts.map((part) => part.slot_id))];
    const slots = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "DailyMealPlanSlot" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR KEY SHARE`;
    return new Set(slots.map((slot) => slot.id));
  }

  /**
   * The recipes the saved rows came from, how many foods each brings (`lines`) and how many of them stand open:
   * putRecipe would add the others. Without a title and a number of foods when the caller can no longer open one.
   */
  private async recipesOf(viewer: RecipeViewer, rows: ListItem[]) {
    const ids = [...new Set(rows.flatMap((row) => row.source_recipe_id ?? []))];
    if (ids.length === 0) return [];
    const found = await this.prisma.recipe.findMany({
      where: { AND: [{ id: { in: ids } }, visibleRecipesWhere(viewer)] },
      select: RECIPE_FIELDS,
    });
    return ids.map((id) => {
      const open = rows.filter(
        (row) => row.source_recipe_id === id && !row.is_checked && row.source_plan_slot_id === null,
      );
      const recipe = found.find((one) => one.id === id);
      if (!recipe) {
        return { id, title: null, servings: null, foods: null, open: open.length, lines: [] };
      }
      const lines = recipeLines(recipe);
      const { title, servings } = recipe;
      const stand = lines.length - linesNotOpen(lines, open).length;
      return { id, title, servings, foods: lines.length, open: stand, lines };
    });
  }
}

/** The days it can be somewhere now, by the server's clock: yesterday, today and tomorrow. */
function daysAround(): string[] {
  const today = new Date().toISOString().slice(0, 10);
  return [dayAfter(today, -1), today, dayAfter(today, 1)];
}

/** A saved row whose food the plan of these days brings by itself stands on the list once; the row stays saved. */
function notOf(meals: PlannedMeal[]) {
  const key = (slot: string, name: string) => JSON.stringify([slot, name.trim().toLowerCase()]);
  const brought = new Set(
    meals.flatMap((meal) => meal.foods.map(({ food }) => key(meal.slot_id, food.name))),
  );
  return (row: ListItem) =>
    row.source_plan_slot_id === null ||
    ![row.name, rowFood(row).name].some((name) =>
      brought.has(key(row.source_plan_slot_id ?? '', name)),
    );
}

/** `lines`: of the recipe it came from, when it came from one. */
function rowItem(row: ListItem, lines?: readonly string[]): ShoppingItem {
  const typed = {
    quantity: row.quantity,
    unit: row.unit ?? '',
    size: null,
    grams: null,
    words: null,
  };
  const food = row.source_recipe_id === null ? { name: row.name, ...typed } : rowFood(row, lines);
  return {
    id: row.id,
    ...food,
    is_checked: row.is_checked,
    meal_id: null,
    recipe_id: row.source_recipe_id,
    added_at: row.added_at,
  };
}
