/**
 * RECIPES-BE: the in-memory Prisma double of recipe-library.spec.ts and prep-guide-suggestions.spec.ts
 * (the two older recipe suites share its library_key and order rules).
 * It EVALUATES the where and orderBy clauses the services send, as Postgres would (a comparison with an
 * empty created_by_id is never true); any other key or shape throws, so a clause it does not know fails
 * the test in place of matching in silence. Made-up people: coach Sam, clients Jordan and Ana.
 */
import type { Role } from '@prisma/client';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { asPrismaDouble } from '../../src/regimes/__tests__/prisma-test-double';

export type Row = Record<string, unknown>;
export interface RecipeRow extends Row {
  id: string;
  title: string;
  library_key: string | null;
  created_by_id: string | null;
  is_public: boolean;
  allergens: string[];
  allergens_may_contain: string[];
  tags: string[];
  created_at: Date;
}

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const only = (v: unknown, key: string): v is Row => isRow(v) && Object.keys(v).join() === key;
const unknownClause = (k: string, v: unknown): never => {
  throw new Error(`the double does not know this clause: ${k} ${JSON.stringify(v)}`);
};
const both = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

/** `library_key` in a where clause: null, or { not: null }. */
export function libraryKeyMatches(key: string | null, clause: unknown): boolean {
  if (clause === null) return key === null;
  if (only(clause, 'not') && clause.not === null) return key !== null;
  return unknownClause('library_key', clause);
}

/** Sorts as Postgres does: ascending puts an empty key last unless the clause says nulls first. */
export function sortRecipes<T extends { id: string; library_key: string | null; created_at: Date }>(
  rows: readonly T[],
  orderBy: unknown,
): T[] {
  const byKey = (first: boolean) => (a: T, b: T) => {
    if (a.library_key === b.library_key) return 0;
    if (a.library_key === null) return first ? -1 : 1;
    if (b.library_key === null) return first ? 1 : -1;
    return a.library_key < b.library_key ? -1 : 1;
  };
  const steps = both(orderBy).map((o) => {
    if (only(o, 'created_at') && o.created_at === 'desc') {
      return (a: T, b: T) => b.created_at.getTime() - a.created_at.getTime();
    }
    if (only(o, 'id') && o.id === 'asc') return (a: T, b: T) => (a.id < b.id ? -1 : 1);
    const key = only(o, 'library_key') ? o.library_key : null;
    if (key === 'asc') return byKey(false);
    if (only(key, 'sort,nulls') && key.sort === 'asc') return byKey(key.nulls === 'first');
    return unknownClause('orderBy', o);
  });
  return [...rows].sort((a, b) => steps.reduce((d, step) => d || step(a, b), 0));
}

export class RecipeLibraryDb {
  users = new Map<string, { role: Role; coach_id: string | null; deleted_at: Date | null }>();
  profiles = new Map<string, { dietary_restrictions: unknown[]; dietary_pattern: string | null }>();
  recipes: RecipeRow[] = [];
  saved: Array<{ id: string; user_id: string; recipe_id: string; saved_at: Date }> = [];
  templates: Row[] = [];
  /** Every recipe.findMany argument, in call order. */
  recipeReads: Row[] = [];
  private clock = Date.UTC(2026, 11, 1, 12);
  private readonly tick = () => new Date((this.clock += 1000));

  person(id: string, role: Role, coach_id: string | null = null): RecipeViewer {
    this.users.set(id, { role, coach_id, deleted_at: null });
    return { id, role, coach_id };
  }

  /** What a person saved on the profile: restriction words, and the eating pattern. */
  answers(
    id: string,
    dietary_restrictions: unknown[],
    dietary_pattern: string | null = null,
  ): void {
    this.profiles.set(id, { dietary_restrictions, dietary_pattern });
  }

  private add(over: Partial<RecipeRow> & { title: string }): RecipeRow {
    const at = this.tick();
    const row: RecipeRow = {
      id: `recipe-${this.recipes.length + 1}`,
      description: null,
      image_url: null,
      prep_time_min: 10,
      cook_time_min: 20,
      servings: 4,
      calories: 313,
      protein: 17,
      carbs: 48,
      fat: 6,
      ingredients: ['1 cup rice'],
      instructions: ['Cook it.'],
      tags: [],
      allergens: [],
      allergens_declared: true,
      is_public: false,
      library_key: null,
      fiber: null,
      allergens_may_contain: [],
      source_name: null,
      created_by_id: null,
      created_at: at,
      updated_at: at,
      ...over,
    };
    this.recipes.push(row);
    return row;
  }

  /** A recipe a person wrote. */
  personal(created_by_id: string, title: string, over: Partial<RecipeRow> = {}): RecipeRow {
    return this.add({ title, created_by_id, ...over });
  }

  /** A recipe of the app: `contains` and `may` are kept as the loader keeps them (allergens holds both). */
  library(
    slug: string,
    {
      contains = [],
      may = [],
      tags = [],
      ...over
    }: { contains?: string[]; may?: string[]; tags?: string[] } & Row = {},
  ): RecipeRow {
    return this.add({
      title: slug,
      library_key: `tgp/${slug}`,
      allergens: [...contains, ...may],
      allergens_may_contain: may,
      is_public: true,
      tags,
      fiber: 11,
      source_name: 'One-Pot Meals, November 2022, US Department of Veterans Affairs',
      ...over,
    });
  }

  save(user_id: string, recipe: RecipeRow): void {
    const id = `saved-${this.saved.length + 1}`;
    this.saved.push({ id, user_id, recipe_id: recipe.id, saved_at: this.tick() });
  }

  matches(r: RecipeRow, where: unknown): boolean {
    if (!isRow(where)) return unknownClause('where', where);
    return Object.entries(where).every(([k, v]): boolean => {
      switch (k) {
        case 'OR':
          return both(v).some((w) => this.matches(r, w));
        case 'AND':
          return both(v).every((w) => this.matches(r, w));
        case 'NOT':
          return both(v).every((w) => !this.matches(r, w));
        case 'id':
          if (typeof v === 'string') return r.id === v;
          return only(v, 'in') ? both(v.in).includes(r.id) : unknownClause(k, v);
        case 'created_by_id':
          return typeof v === 'string' ? r.created_by_id === v : unknownClause(k, v);
        case 'library_key':
          return libraryKeyMatches(r.library_key, v);
        case 'is_public':
          return typeof v === 'boolean' ? r.is_public === v : unknownClause(k, v);
        case 'created_by': {
          if (!only(v, 'role,deleted_at') || !only(v.role, 'in') || v.deleted_at !== null) {
            return unknownClause(k, v);
          }
          const author = r.created_by_id === null ? undefined : this.users.get(r.created_by_id);
          return !!author && both(v.role.in).includes(author.role) && author.deleted_at === null;
        }
        case 'allergens':
        case 'allergens_may_contain':
        case 'tags':
          if (only(v, 'has')) return both(r[k]).includes(v.has);
          return only(v, 'hasSome')
            ? both(v.hasSome).some((c) => both(r[k]).includes(c))
            : unknownClause(k, v);
        default:
          return unknownClause(k, v);
      }
    });
  }

  private shaped(r: RecipeRow, args: Row): Row {
    if (isRow(args.select)) {
      const { select } = args;
      return Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]));
    }
    const include = isRow(args.include) ? args.include : {};
    const mine = this.saved.filter((s) => s.recipe_id === r.id);
    return {
      ...r,
      ...(include._count ? { _count: { saved_by: mine.length } } : {}),
      ...(isRow(include.saved_by) && isRow(include.saved_by.where)
        ? {
            saved_by: mine.filter(
              (s) => s.user_id === (include.saved_by as { where: Row }).where.user_id,
            ),
          }
        : {}),
    };
  }

  /** The three services over this data, and the day of a client whose coach Sam gave the meals in `templates`. */
  services() {
    const prisma = asPrismaDouble({
      // With FEATURE_DUNNING_V2 on, the day asks for unpaid and for refunded plans; nobody here has one.
      dunningState: { findMany: async () => [] },
      clientPurchase: { findMany: async () => [] },
      userProfile: {
        findUnique: async ({ where, select }: { where: { user_id: string }; select: Row }) => {
          const p = this.profiles.get(where.user_id);
          return p ? Object.fromEntries(Object.entries(p).filter(([k]) => select[k])) : null;
        },
      },
      user: {
        findFirst: async ({ where }: { where: { id: string } }) => {
          const u = this.users.get(where.id);
          return u ? { id: where.id, role: u.role, coach_id: u.coach_id } : null;
        },
      },
      recipe: {
        findMany: async (args: Row) => {
          this.recipeReads.push(args);
          const rows = this.recipes.filter((r) => this.matches(r, args.where));
          const sorted = args.orderBy === undefined ? rows : sortRecipes(rows, args.orderBy);
          return sorted
            .slice(0, Number(args.take ?? sorted.length))
            .map((r) => this.shaped(r, args));
        },
        findFirst: async (args: Row) => {
          const r = this.recipes.find((x) => this.matches(x, args.where));
          return r ? this.shaped(r, args) : null;
        },
        create: async ({ data }: { data: Partial<RecipeRow> & { title: string } }) =>
          this.add(data),
      },
      savedRecipe: {
        findMany: async (args: {
          where: { user_id: string; recipe: unknown };
          take: number;
          include: Row;
        }) => {
          const rows = this.saved
            .filter((s) => s.user_id === args.where.user_id)
            .sort((a, b) => b.saved_at.getTime() - a.saved_at.getTime())
            .flatMap((s) => {
              const r = this.recipes.find((x) => x.id === s.recipe_id);
              const include = isRow(args.include.recipe) ? args.include.recipe : {};
              return r && this.matches(r, args.where.recipe)
                ? [{ ...s, recipe: this.shaped(r, include) }]
                : [];
            });
          return rows.slice(0, args.take);
        },
        upsert: async ({ create }: { create: { user_id: string; recipe_id: string } }) => {
          const row = { id: `saved-${this.saved.length + 1}`, saved_at: this.tick(), ...create };
          this.saved.push(row);
          return row;
        },
      },
      mealTemplate: {
        create: async ({ data }: { data: Row }) => {
          const row = { id: `meal-${this.templates.length + 1}`, archived_at: null, ...data };
          this.templates.push(row);
          return row;
        },
        findMany: async () => [],
      },
      dailyMealPlanAssignment: {
        findMany: async () => [
          {
            id: 'assignment-1',
            daily_meal_plan: {
              id: 'plan-1',
              coach_id: 'sam',
              slots: this.templates.map((t, i) => ({
                id: `slot-${i}`,
                meal_template_id: t.id,
                meal_template: t,
              })),
            },
          },
        ],
      },
      dailyMealPlanRevision: { findMany: async () => [] },
      notificationPreferences: { findUnique: async () => null },
      coachProfile: { findUnique: async () => null },
      coachingSession: { findUnique: async () => null },
    });
    return {
      recipes: new RecipesService(prisma),
      prep: new PrepGuideService(prisma),
      meals: new RealMealPlansService(prisma),
    };
  }
}

/** The machine code and the sentence of a refusal, or 'opened' when nothing was refused. */
export async function refusal(answer: Promise<unknown>): Promise<unknown> {
  try {
    await answer;
    return 'opened';
  } catch (e) {
    const err = e as {
      getStatus?: () => number;
      getResponse?: () => { code?: string; message?: string };
    };
    if (!err.getStatus || !err.getResponse) throw e;
    const { code, message } = err.getResponse();
    return { status: err.getStatus(), code, message };
  }
}

export const titles = (rows: readonly unknown[]): unknown[] => rows.map((r) => (r as Row).title);
