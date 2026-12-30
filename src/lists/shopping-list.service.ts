import { BadRequestException, Injectable } from '@nestjs/common';
import type { ListItem, Prisma } from '@prisma/client';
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
  mealFoods,
  mealPart,
  partOf,
  planId,
  readPlanId,
  recipeLines,
  rowFood,
  type ShopFood,
  windowFrom,
} from './shopping-list';

const DAY_MS = 86_400_000;
/** pg_advisory_xact_lock namespace, one recipe at a time per client: ASCII 'shop'. */
const LOCK_NS_SHOPPING_RECIPE = 0x73686f70;

const RECIPE_FIELDS = { id: true, title: true, servings: true, ingredients: true } as const;

interface PlannedMeal {
  id: string;
  day: string;
  slot_id: string;
  slot_label: string;
  name: string;
  recipe_id: string | null;
  servings: number | null;
  foods: { id: string; food: ShopFood }[];
}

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
    const marked = new Map(
      marks.map((m) => [planId(m.day.toISOString().slice(0, 10), m.slot_id, m.part), m]),
    );
    const saved = rows.filter(notOf(meals));
    const isOff = (id: string) => marked.get(id)?.is_off ?? false;
    const planFood = meals
      .filter((meal) => !isOff(meal.id))
      .flatMap((meal) =>
        meal.foods
          .filter(({ id }) => !isOff(id))
          .map(
            ({ id, food }): ShoppingItem => ({
              id,
              ...food,
              is_checked: marked.get(id)?.is_checked ?? false,
              meal_id: meal.id,
              recipe_id: null,
              added_at: null,
            }),
          ),
      );
    return {
      date,
      meals: meals.map(({ foods: _foods, slot_id: _slot, ...meal }) => ({
        ...meal,
        off: isOff(meal.id),
      })),
      recipes: await this.recipesOf(viewer, saved),
      items: [...planFood, ...saved.map(rowItem)],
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
    const mark = {
      ...(is_checked !== undefined && { is_checked }),
      ...(off !== undefined && { is_off: off }),
    };
    return this.prisma.$transaction(async (tx) => {
      for (const swept of this.sweep(viewer.id, tx)) await swept;
      const rows = await tx.listItem.updateMany({
        where: { id: { in: [...asked] }, user_id: viewer.id },
        data: row,
      });
      const slots = await this.holdSlots(tx, parts);
      const held = parts.filter((part) => slots.has(part.slot_id));
      if (held.length > 0) {
        await tx.shoppingPlanMark.createMany({
          data: held.map((part) => ({ user_id: viewer.id, ...part, ...mark })),
          skipDuplicates: true,
        });
        await tx.shoppingPlanMark.updateMany({
          where: { user_id: viewer.id, OR: held },
          data: mark,
        });
      }
      return { changed: rows.count + held.length };
    });
  }

  async putRecipe(viewer: RecipeViewer, id: string) {
    const recipe = await this.prisma.recipe.findFirst({
      where: { AND: [{ id }, visibleRecipesWhere(viewer)] },
      select: { ...RECIPE_FIELDS, created_by_id: true, allergens: true },
    });
    if (!recipe) throw recipeNotFound();
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    if (hiddenForAllergens(recipe, viewer, avoid)) throw recipeHiddenForAllergens();
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_SHOPPING_RECIPE}::int4, hashtext(${viewer.id}))`;
      for (const swept of this.sweep(viewer.id, tx)) await swept;
      const there = await tx.listItem.count({
        where: { user_id: viewer.id, source_recipe_id: id, off_at: null },
      });
      if (there > 0) return { added: 0 };
      // The lines as they stand, as a phone of today saves them: it can read and show them too.
      const { count } = await tx.listItem.createMany({
        data: recipeLines(recipe).map((name) => ({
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
          const id = planId(day, slot_id, mealPart(meal.name));
          const seen = new Map<string, number>();
          meals.set(id, {
            id,
            day,
            slot_id,
            slot_label,
            name: meal.name,
            recipe_id: recipe?.id ?? null,
            servings,
            foods: foods.map((food) => {
              const nth = seen.get(partOf(food, 0)) ?? 0;
              seen.set(partOf(food, 0), nth + 1);
              return { id: planId(day, slot_id, partOf(food, nth)), food };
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

  /** Of these ids, the planned meals and foods that are on the caller's plan on a day some phone may show now. */
  private async partsOnPlan(viewer: RecipeViewer, asked: ReadonlySet<string>) {
    const parts = [...asked].flatMap((id) => readPlanId(id) ?? []);
    const named = new Set(parts.map((part) => part.day));
    const [first, , last] = daysAround();
    const days = [first, ...windowFrom(dayAfter(first, 1)), dayAfter(last, 6)].filter((day) =>
      named.has(day),
    );
    if (days.length === 0) return [];
    const meals = await this.planned(viewer, days);
    return meals
      .flatMap((meal) => [meal.id, ...meal.foods.map((food) => food.id)])
      .filter((id) => asked.has(id))
      .flatMap((id) => readPlanId(id) ?? [])
      .map((part) => ({ ...part, day: new Date(part.day) }));
  }

  /** The slots that still stand, held until the marks are written: a coach may be taking a meal off the plan. */
  private async holdSlots(tx: Prisma.TransactionClient, parts: { slot_id: string }[]) {
    if (parts.length === 0) return new Set<string>();
    const ids = [...new Set(parts.map((part) => part.slot_id))];
    const slots = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "DailyMealPlanSlot" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR KEY SHARE`;
    return new Set(slots.map((slot) => slot.id));
  }

  /** The recipes the saved rows came from; without a title when the caller can no longer open one. */
  private async recipesOf(viewer: RecipeViewer, rows: ListItem[]) {
    const ids = [...new Set(rows.flatMap((row) => row.source_recipe_id ?? []))];
    if (ids.length === 0) return [];
    const found = await this.prisma.recipe.findMany({
      where: { AND: [{ id: { in: ids } }, visibleRecipesWhere(viewer)] },
      select: { id: true, title: true, servings: true },
    });
    return ids.map(
      (id) => found.find((recipe) => recipe.id === id) ?? { id, title: null, servings: null },
    );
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

function rowItem(row: ListItem): ShoppingItem {
  const typed = {
    quantity: row.quantity,
    unit: row.unit ?? '',
    size: null,
    grams: null,
    words: null,
  };
  const food = row.source_recipe_id === null ? { name: row.name, ...typed } : rowFood(row);
  return {
    id: row.id,
    ...food,
    is_checked: row.is_checked,
    meal_id: null,
    recipe_id: row.source_recipe_id,
    added_at: row.added_at,
  };
}
