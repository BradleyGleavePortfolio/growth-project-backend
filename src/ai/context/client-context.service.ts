import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { closedPieces, openWorkoutsWhere } from '../../checkout/dunning-v2/unpaid-plan-pieces';
import { PrismaService } from '../../prisma.service';
import { sanitizePromptInput } from '../utils/sanitize-prompt-input';
import {
  ClientContext,
  ClientContextCheckIn,
  ClientContextFoodLogTotals,
  ClientContextProfile,
  ClientContextWorkoutAssignment,
  ClientContextWeightPoint,
} from './client-context.types';
import { notInBlockWith } from '../../messaging/block-pair';
import { authorReadableBy } from '../../common/count-rule';
import {
  countNotKnown,
  foodsWithoutNumber,
  type FoodsWithoutNumber,
} from '../../food/food-not-known';
import { sorenessForModel } from '../../check-ins/soreness';
import { WEIGH_INS_OLDEST_FIRST } from '../../weight/weight-order';
import { clientWeek } from '../../coach/client-week';
import { dayCounts, LOGGED_WORKOUT, PLANNED_DAY, workoutsOfDay } from '../../coach/not-done';
import { resolveRecipientTimeZone } from '../../notifications/recipient-timezone';
import { plannedDay, plannedFrom } from '../../workout/planned-day';
import { daysRead } from './workout-days';

// Coach AI v1 — per-client context builder.
//
// Superset of the data PrivateContextService.loadClientContext exposes to
// the gateway path. The coach-AI engine reads from here exclusively; the
// gateway / chat path still uses its own narrower builder
// (PrivateContextService / ClientAIContextService) to avoid blast-radius.
//
// Refactor note: per the v1 plan, this is the shared seam. Future work
// can route `ClientAIContextService.build` and PrivateContextService's
// loader through a single normalized view onto this builder; we have
// kept that out of v1 to keep the blast radius narrow.

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

const ageFromDob = (dob: Date | null | undefined): number | null => {
  if (!dob) return null;
  const ms = Date.now() - new Date(dob).getTime();
  if (ms <= 0) return null;
  return Math.floor(ms / (365.25 * 24 * 60 * 60 * 1000));
};

const firstNameOf = (name: string | null | undefined): string => {
  if (!name) return 'Client';
  const trimmed = name.trim();
  if (!trimmed) return 'Client';
  return trimmed.split(/\s+/)[0];
};

const clampStr = (s: string | null | undefined, max: number): string | null => {
  if (!s) return null;
  const t = s.trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

// Sanitize a Prisma `Json?` value while preserving structure. String leaves are
// run through sanitizePromptInput; arrays/objects recurse; primitives pass
// through. The previous implementation called `String(value)` on objects which
// produced "[object Object]" and discarded the data — the leak the test caught.
const STRING_LEAF_MAX = 400;
const DAY_MS = 86_400_000;
const sanitizeJsonValue = (value: unknown): unknown => {
  if (value == null) return null;
  if (typeof value === 'string') return sanitizePromptInput(value, STRING_LEAF_MAX);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(sanitizeJsonValue);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return null;
};

@Injectable()
export class ClientContextService {
  private readonly logger = new Logger(ClientContextService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Build the per-client context snapshot. Single round trip of parallel
  // queries; everything stays under ~5KB JSON so an AIDraft.inputContext
  // snapshot fits in a single PG row comfortably.
  //
  // `viewerId` is the coach the context is built for (ACTUAL-AUTHOR-READS-BE):
  // a message whose author is in a block with them stays out of the excerpt.
  // With none given it is the client's coach, whose thread it is.
  // `windowDays` is how many days back a look asks for: more than seven reads more planned days.
  async build(clientId: string, viewerId?: string, windowDays?: number): Promise<ClientContext> {
    const user = await this.prisma.user.findUnique({
      where: { id: clientId },
      include: {
        profile: true,
      },
    });
    if (!user) {
      this.logger.warn(`build called for unknown clientId=${clientId}`);
      return this.emptyContext(clientId);
    }
    // UNPAID-PLAN-CLOSES-BE: no open workout of a plan closed for want of payment.
    const notClosed = openWorkoutsWhere(await closedPieces(this.prisma, clientId));

    // The client's own day, as in the week the coach sees: their zone, else the reader's.
    const zone =
      (await resolveRecipientTimeZone(this.prisma, clientId)) ??
      (await resolveRecipientTimeZone(this.prisma, viewerId ?? user.coach_id ?? clientId)) ??
      'America/Los_Angeles';
    const week = clientWeek(new Date(), zone);
    // EVENING: food and weigh-ins carry that day at 00:00 UTC.
    const today = new Date(week.today);
    const ninetyDaysAgo = new Date(today.getTime() - 90 * DAY_MS);
    const sevenDaysAgo = new Date(today.getTime() - 7 * DAY_MS);
    const ahead = plannedFrom(week.tomorrow, week.tomorrowFrom);
    const read = daysRead(windowDays);
    const { snapshot, adjustment_proposals } = PLANNED_DAY;
    const include = {
      workout_plan: true,
      snapshot,
      adjustment_proposals,
    } satisfies Prisma.ClientWorkoutAssignmentInclude;
    const [
      macroTarget,
      weightLogs,
      daysBehind,
      daysAhead,
      foodEntries7d,
      foodEntriesToday,
      checkIns,
      lastCoachMessage,
      coachUser,
    ] = await Promise.all([
      this.prisma.macroTarget.findFirst({
        where: { client_id: clientId, archived_at: null },
        orderBy: { effective_from: 'desc' },
      }),
      this.prisma.weightLog.findMany({
        where: { user_id: clientId, date: { gte: ninetyDaysAgo } },
        orderBy: WEIGH_INS_OLDEST_FIRST,
      }),
      this.prisma.clientWorkoutAssignment.findMany({
        where: {
          ...{ client_id: clientId, scheduled_for: { gte: ninetyDaysAgo }, ...notClosed },
          NOT: ahead,
        },
        orderBy: { scheduled_for: 'desc' },
        take: read.behind,
        include,
      }),
      this.prisma.clientWorkoutAssignment.findMany({
        where: { client_id: clientId, ...notClosed, ...ahead },
        orderBy: { scheduled_for: 'asc' },
        take: read.ahead,
        include,
      }),
      this.prisma.loggedFoodEntry.findMany({
        where: { user_id: clientId, date: { gte: sevenDaysAgo, lt: today } },
        include: { food_item: true },
      }),
      this.prisma.loggedFoodEntry.findMany({
        where: { user_id: clientId, date: today },
        include: { food_item: true },
      }),
      this.prisma.checkIn.findMany({
        where: { user_id: clientId },
        orderBy: { date: 'desc' },
        take: 3,
      }),
      user.coach_id
        ? this.prisma.coachMessage.findFirst({
            // FX-1141 (Sol B2): none from a chat in a block either way.
            // ACTUAL-AUTHOR-READS-BE (LS-1197R2 B2): and none by an author in a
            // block with the coach reading, before the newest is chosen.
            where: {
              coach_id: user.coach_id,
              client_id: clientId,
              coach: notInBlockWith(clientId),
              // FR-1205 (LO-1205 B1): and none while the client is in a block
              // with the coach reading (a team coach's own pair).
              client: notInBlockWith(viewerId ?? user.coach_id),
              AND: [authorReadableBy(viewerId ?? user.coach_id)],
            },
            orderBy: { created_at: 'desc' },
          })
        : Promise.resolve(null),
      user.coach_id
        ? this.prisma.user.findUnique({ where: { id: user.coach_id } })
        : Promise.resolve(null),
    ]);

    // ROMAN-COUNTS-BE: every workout of this client that names one of these days.
    const assignments = [...daysBehind, ...daysAhead];
    const ids = assignments.map((a) => a.id);
    const naming = workoutsOfDay(
      !ids.length
        ? []
        : await this.prisma.workoutSession.findMany({
            where: { user_id: clientId, exercises: { some: { plan_assignment_id: { in: ids } } } },
            select: LOGGED_WORKOUT,
          }),
    );

    const excerpt = lastCoachMessage?.body
      ? sanitizePromptInput(clampStr(lastCoachMessage.body, 240) ?? '') || null
      : null;
    const profile = user.profile;
    const profileBlock: ClientContextProfile = {
      height_cm: profile?.height_cm ?? null,
      current_weight_lbs: profile?.current_weight_lbs ?? null,
      target_weight_lbs: profile?.target_weight_lbs ?? null,
      goal_type: profile?.goal_type ?? 'maintenance',
      activity_level: profile?.activity_level ?? 'moderate',
      workout_experience: profile?.workout_experience ?? 'beginner',
      has_gym_membership: profile?.has_gym_membership ?? false,
      preferred_snacks: (profile?.preferred_snacks ?? []).map((s) =>
        typeof s === 'string' ? sanitizePromptInput(s, 200) : s,
      ),
      dietary_pattern: profile?.dietary_pattern ?? null,
      dietary_restrictions: (profile?.dietary_restrictions ?? []).map((s) =>
        typeof s === 'string' ? sanitizePromptInput(s, 200) : s,
      ),
      workout_days_per_week: profile?.workout_days_per_week ?? null,
      meals_per_day: profile?.meals_per_day ?? null,
      equipment_access: (profile?.equipment_access ?? []).map((s) =>
        typeof s === 'string' ? sanitizePromptInput(s, 200) : s,
      ),
      bio: profile?.bio ? sanitizePromptInput(clampStr(profile.bio, 240) ?? '') || null : null,
      injuries: (profile?.injuries ?? []).map((inj) =>
        typeof inj === 'string' ? sanitizePromptInput(inj, 200) : inj,
      ),
      food_preferences:
        profile?.food_preferences != null ? sanitizeJsonValue(profile.food_preferences) : null,
      preferred_training_time: profile?.preferred_training_time
        ? sanitizePromptInput(profile.preferred_training_time, 100)
        : null,
    };

    const todayTotals = this.totalsOf(foodEntriesToday);
    const calories = todayTotals.calories;
    const remainingCal =
      macroTarget?.calories_kcal != null ? macroTarget.calories_kcal - calories : null;
    const remainingProtein =
      macroTarget?.protein_g != null ? macroTarget.protein_g - todayTotals.protein_g : null;
    const pctCal =
      macroTarget?.calories_kcal != null && macroTarget.calories_kcal > 0
        ? Math.round((calories / macroTarget.calories_kcal) * 100)
        : null;

    const foodLogTotals: ClientContextFoodLogTotals = this.average7d(
      foodEntries7d,
      sevenDaysAgo,
      today,
    );

    return {
      client_id: clientId,
      identity: {
        first_name: firstNameOf(user.name),
        age_years: ageFromDob(profile?.date_of_birth ?? null),
        sex: profile?.sex ?? 'prefer_not_to_say',
      },
      profile: profileBlock,
      prescribed: {
        calories: macroTarget?.calories_kcal ?? profile?.macro_target_calories ?? null,
        protein_g: macroTarget?.protein_g ?? profile?.macro_target_protein_g ?? null,
        carbs_g: macroTarget?.carbs_g ?? profile?.macro_target_carbs_g ?? null,
        fat_g: macroTarget?.fats_g ?? profile?.macro_target_fat_g ?? null,
        fiber_g: macroTarget?.fiber_g ?? null,
        meals_per_day: profile?.meals_per_day ?? null,
        water_ml: profile?.water_goal_oz ? Math.round(profile.water_goal_oz * 29.5735) : null,
        effective_from: macroTarget?.effective_from
          ? macroTarget.effective_from.toISOString()
          : null,
      },
      today: {
        date: isoDate(today),
        calories: Math.round(calories),
        protein_g: Math.round(todayTotals.protein_g),
        carbs_g: Math.round(todayTotals.carbs_g),
        fat_g: Math.round(todayTotals.fat_g),
        ...foodsWithoutNumber(foodEntriesToday),
        remaining_calories: remainingCal != null ? Math.round(remainingCal) : null,
        remaining_protein_g: remainingProtein != null ? Math.round(remainingProtein) : null,
        pct_calories: pctCal,
      },
      weight_trend_90d: weightLogs.map<ClientContextWeightPoint>((w) => ({
        date: isoDate(w.date),
        weight_lbs: w.weight_lbs,
      })),
      recent_workout_assignments: assignments.map<ClientContextWorkoutAssignment>((a) => ({
        date: plannedDay(a.scheduled_for, week.dayOf),
        completed_at: a.completed_at ? a.completed_at.toISOString() : null,
        post_rpe: a.post_rpe,
        post_notes: a.post_notes
          ? sanitizePromptInput(clampStr(a.post_notes, 200) ?? '') || null
          : null,
        plan_name: a.workout_plan?.name ?? 'Unknown plan',
        plan_type: a.workout_plan?.type ?? 'strength',
        ...dayCounts(a, naming(a.id)),
      })),
      workouts_today: week.today,
      food_log_totals_last_7d: foodLogTotals,
      recent_check_ins: checkIns.map<ClientContextCheckIn>((c) => ({
        date: isoDate(c.date),
        type: c.type,
        mood: c.mood,
        energy: c.energy,
        ...sorenessForModel(c.soreness),
        sleep_hours: c.sleep_hours,
        notes: c.notes ? sanitizePromptInput(clampStr(c.notes, 200) ?? '') || null : null,
      })),
      coach: {
        coach_id: user.coach_id ?? null,
        coach_name: coachUser ? firstNameOf(coachUser.name) : null,
        has_coach: !!user.coach_id,
        last_coach_message_excerpt: excerpt,
      },
      // FR-1205 (LS-1205 B1): who wrote the excerpt, kept beside the stored
      // snapshot (no prompt reads it) so a saved draft can be withheld later
      // while that author is in a block with the reader.
      excerpt_author_id: excerpt ? (lastCoachMessage?.sender_id ?? null) : null,
      generated_at: new Date().toISOString(),
    };
  }

  private totalsOf(
    entries: Array<{
      food_item: {
        calories: number;
        protein_g: number;
        carbs_g: number | null;
        fat_g: number | null;
      };
      quantity_multiplier: number;
    }>,
  ): { calories: number; protein_g: number; carbs_g: number; fat_g: number } {
    let cal = 0,
      pro = 0,
      carb = 0,
      fat = 0;
    for (const e of entries) {
      cal += e.food_item.calories * e.quantity_multiplier;
      pro += e.food_item.protein_g * e.quantity_multiplier;
      carb += (e.food_item.carbs_g ?? 0) * e.quantity_multiplier;
      fat += (e.food_item.fat_g ?? 0) * e.quantity_multiplier;
    }
    return { calories: cal, protein_g: pro, carbs_g: carb, fat_g: fat };
  }

  private average7d(
    entries: Array<{
      date: Date;
      food_item: {
        calories: number;
        protein_g: number;
        carbs_g: number | null;
        fat_g: number | null;
      };
      quantity_multiplier: number;
    }>,
    from: Date,
    to: Date,
  ): ClientContextFoodLogTotals {
    const byDay = new Map<string, { cal: number; pro: number; carb: number; fat: number }>();
    const withoutNumber: { foods_without_number?: FoodsWithoutNumber } = {};
    for (const e of entries) {
      const t = e.date.getTime();
      if (t < from.getTime() || t >= to.getTime()) continue;
      const k = isoDate(e.date);
      const cur = byDay.get(k) ?? { cal: 0, pro: 0, carb: 0, fat: 0 };
      cur.cal += e.food_item.calories * e.quantity_multiplier;
      cur.pro += e.food_item.protein_g * e.quantity_multiplier;
      cur.carb += (e.food_item.carbs_g ?? 0) * e.quantity_multiplier;
      cur.fat += (e.food_item.fat_g ?? 0) * e.quantity_multiplier;
      countNotKnown(withoutNumber, e.food_item);
      byDay.set(k, cur);
    }
    const days = byDay.size;
    if (days === 0) {
      return { days_logged: 0, avg_calories: 0, avg_protein_g: 0, avg_carbs_g: 0, avg_fat_g: 0 };
    }
    let cal = 0,
      pro = 0,
      carb = 0,
      fat = 0;
    for (const d of byDay.values()) {
      cal += d.cal;
      pro += d.pro;
      carb += d.carb;
      fat += d.fat;
    }
    return {
      days_logged: days,
      avg_calories: Math.round(cal / days),
      avg_protein_g: Math.round(pro / days),
      avg_carbs_g: Math.round(carb / days),
      avg_fat_g: Math.round(fat / days),
      ...withoutNumber,
    };
  }

  private emptyContext(clientId: string): ClientContext {
    const date = isoDate(new Date());
    return {
      client_id: clientId,
      identity: { first_name: 'Client', age_years: null, sex: 'prefer_not_to_say' },
      profile: {
        height_cm: null,
        current_weight_lbs: null,
        target_weight_lbs: null,
        goal_type: 'maintenance',
        activity_level: 'moderate',
        workout_experience: 'beginner',
        has_gym_membership: false,
        preferred_snacks: [],
        dietary_pattern: null,
        dietary_restrictions: [],
        workout_days_per_week: null,
        meals_per_day: null,
        equipment_access: [],
        bio: null,
        injuries: [],
        food_preferences: null,
        preferred_training_time: null,
      },
      prescribed: {
        calories: null,
        protein_g: null,
        carbs_g: null,
        fat_g: null,
        fiber_g: null,
        meals_per_day: null,
        water_ml: null,
        effective_from: null,
      },
      today: {
        date,
        calories: 0,
        protein_g: 0,
        carbs_g: 0,
        fat_g: 0,
        remaining_calories: null,
        remaining_protein_g: null,
        pct_calories: null,
      },
      weight_trend_90d: [],
      recent_workout_assignments: [],
      workouts_today: date,
      food_log_totals_last_7d: {
        days_logged: 0,
        avg_calories: 0,
        avg_protein_g: 0,
        avg_carbs_g: 0,
        avg_fat_g: 0,
      },
      recent_check_ins: [],
      coach: {
        coach_id: null,
        coach_name: null,
        has_coach: false,
        last_coach_message_excerpt: null,
      },
      generated_at: new Date().toISOString(),
    };
  }
}
