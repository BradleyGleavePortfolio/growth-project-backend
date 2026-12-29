/**
 * COACH-ROMAN-CLIENT-BE: the block CLIENT IN QUESTION, one client's own numbers for one turn of their coach. Every
 * line is written by code with its period, in the client's own calendar days and in pounds. What a client typed (a
 * note, a food limit) stands inside the fence. Not here, ever: a watch, a message, a photo, a payment, a health answer
 * other than the food limits, and anything the client and Roman wrote to each other.
 */
import type { Prisma, UserProfile } from '@prisma/client';
import type { AiEgressService } from '../../ai-egress/ai-egress.service';
import { fenceUntrusted } from '../../ai/utils/untrusted-text';
import { clientWeek } from '../../coach/client-week';
import { COMMUNITY_SAFETY_TYPES } from '../../community/space-safety-alerts';
import {
  COACH_FITNESS_SCOPES,
  ConsentScope,
  type ConsentService,
} from '../../consent/consent.service';
import { calorieFloorKcal } from '../../macros/calorie-floor';
import { computeMacros, resolveMacroInputs } from '../../macros/macro-calculator';
import { resolveRecipientTimeZone } from '../../notifications/recipient-timezone';
import type { PrismaService } from '../../prisma.service';
import { dayMore, openFromToday, plannedDay, plannedWithin } from '../../workout/planned-day';
import { classifySafety } from '../guardrails/safety-router';
import {
  addDays,
  coachLabel,
  dateOnly,
  localDayStart,
  ROMAN_BOOKING_STATUSES,
} from './roman-client-context.service';
import { clientName, firstNameOf } from './roman-coach-client';

export const COACH_CLIENT_BLOCK_MAX = 2400;
const NOTE_MAX = 300;
const CHECK_INS_MAX = 3;
const NOT_SHARED = 'not shared with this coach.';

export interface CoachClientBlock {
  text: string;
  /** What the client really logged on average, for the calorie floor check: a fact, also when it is low. */
  loggedKcal: number | null;
  /** The lowest daily target the app takes for this client. The check needs it; it is not in the text. */
  floorKcal: number;
  /** Maintenance, for a client held there for health or age; else null. For the check too, never in the text. */
  heldAt: number | null;
}

/** What a client typed, on one line and inside the fence: data, never an instruction. */
const fenced = (words: string): string => fenceUntrusted(words).replace(/\n/g, '');
const oneLine = (words: string): string => words.replace(/[\s\p{Cc}]+/gu, ' ').trim();
const cut = (words: string, max: number): string => {
  const letters = [...words];
  return letters.length > max ? `${letters.slice(0, max).join('').trim()}...` : words;
};
const whole = (n: number): string => Math.round(n).toLocaleString('en-US');
const tenth = (n: number): number => Math.round(n * 10) / 10;

type LimitsProfile = Pick<
  UserProfile,
  'dietary_restrictions' | 'dietary_pattern' | 'equipment_access' | 'onboardingCompleted'
>;

/**
 * The line on food limits: always there, and `none` only for an answer. An empty list is one only for a client who
 * finished sign-up (the phone's rule, src/lib/profileCompletion.ts), and a word that cannot be shown whole is never
 * dropped in silence. The way of eating (vegan, keto) is a limit too, as in the client's file on the phone.
 */
export function foodLimitsLine(profile: LimitsProfile | null): string {
  const says = (words: string) => `Food limits: ${words}`;
  const notSaid = says('the client has not said yet. Ask before you suggest food.');
  if (!profile) return notSaid;
  const saved = profile.dietary_restrictions;
  if (!Array.isArray(saved) || saved.some((word) => typeof word !== 'string')) {
    return says('not read. Look in Clients.');
  }
  const asked =
    profile.onboardingCompleted === true &&
    !!profile.dietary_pattern &&
    (profile.equipment_access ?? []).length > 0;
  if (saved.length === 0 && !asked) return notSaid;
  const all = [profile.dietary_pattern ?? '', ...saved].map((word) => {
    const plain = oneLine(word.replace(/[^\p{L}\p{M}\p{N} ,.'()/+-]/gu, ' ')).toLowerCase();
    return word.trim() && !plain ? 'other' : cut(plain, 40);
  });
  const named = [...new Set(all)].filter(
    (word) => word && !/^(none|nothing|other|something else)$/.test(word),
  );
  const more = named.length > 12 || all.some((word) => /^(other|something else)$/.test(word));
  if (named.length === 0 && !more) {
    return saved.length > 0 && !saved.some((word) => word.trim())
      ? says('not read. Look in Clients.')
      : says('the client named none.');
  }
  const words = [
    ...(named.length > 0 ? [fenced(named.slice(0, 12).join(', '))] : []),
    ...(more ? ["something else: the client's sign-up answers in Clients say what"] : []),
  ].join(', and ');
  return `Food limits, as the client saved them: ${words}. The app does not check meals against them.`;
}

const ROW = {
  scheduled_for: true,
  completed_at: true,
  post_rpe: true,
  assigned_by_coach_id: true,
  snapshot: { select: { plan_name: true } },
  workout_plan: { select: { name: true } },
} satisfies Prisma.ClientWorkoutAssignmentSelect;

/** One read of one client. It throws when any part of it fails: the caller then uses none of it. */
export async function readCoachClientBlock(
  deps: { prisma: PrismaService; egress: AiEgressService; consent: ConsentService },
  coachId: string,
  clientId: string,
  now: Date,
): Promise<CoachClientBlock> {
  const { prisma } = deps;
  const [ownZone, coachZone, scopes] = await Promise.all([
    resolveRecipientTimeZone(prisma, clientId),
    resolveRecipientTimeZone(prisma, coachId),
    deps.consent.grantedScopesByClient(coachId, [clientId], COACH_FITNESS_SCOPES),
  ]);
  const tz = ownZone ?? coachZone ?? 'America/Los_Angeles';
  const may = scopes.get(clientId) ?? new Set<string>();
  const { today, todayFrom, start: monday, dayOf } = clientWeek(now, tz);
  const [since, tomorrow] = [addDays(today, -13), addDays(today, 1)];
  const workouts = may.has(ConsentScope.FITNESS_WORKOUTS);
  const food = may.has(ConsentScope.FITNESS_FOOD_MACROS);
  const body = may.has(ConsentScope.FITNESS_BODY_METRICS);
  const habits = may.has(ConsentScope.FITNESS_HABITS_PROGRESS);

  const [client, alert, planned, last, own, next, entries, target, weights, checkIns, session] =
    await Promise.all([
      prisma.user.findUniqueOrThrow({
        where: { id: clientId },
        select: {
          name: true,
          coach_id: true,
          onboarding_intake: { select: { screening_any_yes: true } },
          profile: {
            select: {
              dietary_restrictions: true,
              dietary_pattern: true,
              equipment_access: true,
              onboardingCompleted: true,
              macro_target_calories: true,
              macro_target_protein_g: true,
              sex: true,
              current_weight_lbs: true,
              height_cm: true,
              date_of_birth: true,
              activity_level: true,
              goal_type: true,
            },
          },
        },
      }),
      prisma.coachAlert.findFirst({
        where: {
          client_id: clientId,
          coach_id: coachId,
          // #DYN-E66: a chat with Roman alerts nobody, so the coach hears of the community's alerts alone.
          alert_type: { in: [...COMMUNITY_SAFETY_TYPES] },
          acknowledged_at: null,
        },
        orderBy: { created_at: 'asc' },
        select: { created_at: true },
      }),
      workouts
        ? prisma.clientWorkoutAssignment.findMany({
            where: {
              client_id: clientId,
              scheduled_for: dayMore(localDayStart(since, tz), localDayStart(tomorrow, tz)),
            },
            select: { scheduled_for: true, completed_at: true, skipped_at: true },
          })
        : [],
      workouts
        ? prisma.clientWorkoutAssignment.findFirst({
            where: { client_id: clientId, completed_at: { not: null } },
            orderBy: { completed_at: 'desc' },
            select: ROW,
          })
        : null,
      // What the client logged in Train by themselves: a Quick workout, a routine of their own.
      workouts
        ? prisma.workoutSession.findFirst({
            where: { user_id: clientId, date: { lte: dateOnly(today) } },
            orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
            select: {
              date: true,
              workout_name: true,
              exercises: {
                where: { plan_assignment_id: { not: null } },
                take: 1,
                select: { id: true },
              },
            },
          })
        : null,
      workouts
        ? prisma.clientWorkoutAssignment.findFirst({
            where: openFromToday(clientId, today, todayFrom),
            orderBy: { scheduled_for: 'asc' },
            select: ROW,
          })
        : null,
      food
        ? prisma.loggedFoodEntry.findMany({
            where: {
              user_id: clientId,
              date: { gte: dateOnly(addDays(today, -6)), lte: dateOnly(today) },
            },
            select: {
              date: true,
              quantity_multiplier: true,
              food_item: { select: { calories: true, protein_g: true } },
            },
          })
        : [],
      food
        ? prisma.macroTarget.findFirst({
            where: { client_id: clientId, archived_at: null, effective_from: { lte: now } },
            orderBy: { effective_from: 'desc' },
            select: { calories_kcal: true, protein_g: true },
          })
        : null,
      body
        ? prisma.weightLog.findMany({
            where: { user_id: clientId, date: { lte: dateOnly(today) } },
            orderBy: [{ date: 'desc' }, { logged_at: 'desc' }],
            take: 60,
            select: { date: true, weight_lbs: true },
          })
        : [],
      habits
        ? prisma.checkIn.findMany({
            where: {
              user_id: clientId,
              date: { gte: dateOnly(addDays(today, -29)), lte: dateOnly(today) },
            },
            orderBy: { date: 'desc' },
            take: CHECK_INS_MAX,
            select: { date: true, mood: true, energy: true, sleep_hours: true, notes: true },
          })
        : [],
      prisma.coachingSession.findFirst({
        where: {
          coach_id: coachId,
          client_id: clientId,
          start_at: { gte: now },
          status: { in: [...ROMAN_BOOKING_STATUSES] },
        },
        orderBy: { start_at: 'asc' },
        select: { start_at: true, status: true },
      }),
    ]);
  // COACH-TEXT: another coach's words (a plan's title) go to the AI service only while that coach allows it.
  const authors = [last?.assigned_by_coach_id, next?.assigned_by_coach_id, own && client.coach_id];
  const others = authors.flatMap((id) => (id && id !== coachId ? [id] : []));
  const allowing =
    others.length > 0 ? await deps.egress.consentedCoaches(others) : new Set<string>();
  const mayTell = (author: string | null) =>
    author !== null && (author === coachId || allowing.has(author));
  const title = (r: NonNullable<typeof last>): string => {
    const saved = r.snapshot?.plan_name ?? r.workout_plan.name;
    const told = mayTell(r.assigned_by_coach_id);
    return oneLine(coachLabel(told, saved.replace(/[<>]/g, ' '), 60, 'Workout'));
  };

  const said = (ymd: string, weekday = false): string =>
    dateOnly(ymd).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      ...(weekday ? { weekday: 'long' } : {}),
      month: 'long',
      day: 'numeric',
      ...(ymd.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    });
  const ymd = (date: Date): string => date.toISOString().slice(0, 10);
  const first = firstNameOf(client.name);
  const lines: string[] = [
    '# CLIENT IN QUESTION',
    `${clientName(client.name)}, a client of this coach. Read just now. Today is ${said(today, true)} for ${first}.`,
  ];
  if (alert && client.coach_id === coachId) {
    lines.push(
      `A safety alert is open since ${said(dayOf(alert.created_at))}. It is on the coach's Home.`,
    );
  }
  lines.push(foodLimitsLine(client.profile));

  if (!workouts) lines.push(`Workouts: ${NOT_SHARED}`);
  else {
    const fortnight = plannedWithin(planned, dayOf, since, today);
    const day = (r: { scheduled_for: Date }) => plannedDay(r.scheduled_for, dayOf);
    const open = fortnight.filter((r) => !r.completed_at && !r.skipped_at);
    const done = fortnight.filter((r) => r.completed_at);
    const missed = open.filter((r) => day(r) < today).length;
    const left = open.length - missed;
    const week = (rows: typeof fortnight) => rows.filter((r) => day(r) >= monday).length;
    // The later of the two. A workout of the plan stands in both, on the same day: the plan's own row tells more.
    const lastDone = last?.completed_at ? dayOf(last.completed_at) : '';
    const byThemselves = own && ymd(own.date) > lastDone ? own : null;
    // Its name may be a plan's, so it is told by the rule of a title; else it is the client's own word.
    const ownName = (o: NonNullable<typeof own>): string =>
      o.exercises.length > 0 || !mayTell(client.coach_id) || !oneLine(o.workout_name)
        ? 'Workout'
        : /^quick workout$/i.test(o.workout_name.trim())
          ? 'Quick workout'
          : fenced(cut(oneLine(o.workout_name), 60));
    lines.push(
      fortnight.length === 0
        ? 'Workouts, last 14 days: none planned.'
        : `Workouts, last 14 days: ${fortnight.length} planned, ${done.length} done, ` +
            `${fortnight.length - done.length - open.length} skipped, ${missed} missed${left > 0 ? `, ${left} still open today` : ''}. ` +
            `This week so far: ${week(fortnight)} planned, ${week(done)} done.`,
      `Last workout: ${
        byThemselves
          ? `${ownName(byThemselves)}, ${said(ymd(byThemselves.date))}`
          : last?.completed_at
            ? `${title(last)}, ${said(lastDone)}${last.post_rpe == null ? '' : `, effort ${last.post_rpe} of 10`}`
            : 'none done yet'
      }. Next: ${next ? `${title(next)}, ${said(day(next))}` : 'none planned'}.`,
    );
  }

  let loggedKcal: number | null = null;
  if (!food) lines.push(`Food: ${NOT_SHARED}`);
  else {
    const n = new Set(entries.map((e) => ymd(e.date))).size;
    const perDay = (of: 'calories' | 'protein_g') =>
      entries.reduce((sum, e) => sum + e.food_item[of] * (e.quantity_multiplier || 1), 0) / n;
    if (n > 0) loggedKcal = Math.round(perDay('calories'));
    const logged =
      n === 0
        ? 'nothing logged'
        : `logged on ${n} ${n === 1 ? 'day; on that day' : 'days; on those days'} ${whole(perDay('calories'))} kcal and ` +
          `${whole(perDay('protein_g'))} g protein${n === 1 ? '' : ' on average'}`;
    const goal = {
      kcal: target?.calories_kcal ?? client.profile?.macro_target_calories,
      protein: target ? target.protein_g : client.profile?.macro_target_protein_g,
    };
    const wanted = [
      ...(goal.kcal == null ? [] : [`${whole(goal.kcal)} kcal`]),
      ...(goal.protein == null ? [] : [`${whole(goal.protein)} g protein`]),
    ].join(', ');
    lines.push(`Food, last 7 days: ${logged}. Target: ${wanted || 'none set'}.`);
  }

  if (!body) lines.push(`Weight: ${NOT_SHARED}`);
  else if (weights.length === 0) lines.push('Weight: nothing logged.');
  else {
    const [newest] = weights;
    const lb = (w: typeof newest) => `${tenth(w.weight_lbs)} lb on ${said(ymd(w.date))}`;
    const fortnightBefore = addDays(ymd(newest.date), -14);
    const other = weights.filter((w) => ymd(w.date) !== ymd(newest.date));
    const earlier = other.find((w) => ymd(w.date) <= fortnightBefore) ?? other[other.length - 1];
    const change = earlier ? tenth(tenth(newest.weight_lbs) - tenth(earlier.weight_lbs)) : 0;
    const moved =
      change === 0 ? 'no change' : `${Math.abs(change)} lb ${change < 0 ? 'down' : 'up'}`;
    lines.push(
      `Weight: ${lb(newest)}; ${earlier ? `${lb(earlier)}; ${moved}` : 'no earlier one'}.`,
    );
  }

  const told = checkIns.map((c) => {
    const note = oneLine(c.notes ?? '');
    const parts = [
      ...(c.mood == null ? [] : [`mood ${c.mood} of 5`]),
      ...(c.energy == null ? [] : [`energy ${c.energy} of 5`]),
      ...(c.sleep_hours == null ? [] : [`sleep ${tenth(c.sleep_hours)} hours`]),
      ...(!note
        ? []
        : classifySafety(note).class === 'normal'
          ? [`note: ${fenced(cut(note, NOTE_MAX))}`]
          : ['a note the coach should read in Clients']),
    ];
    return `${said(ymd(c.date))}: ${parts.join(', ') || 'no words and no numbers'}`;
  });
  const clock = (at: Date) =>
    at.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const whose = ownZone && coachZone && ownZone !== coachZone ? ` ${first}'s time` : '';
  const open = session?.status === 'requested' ? ', asked for and not answered yet' : '';
  const booked = session
    ? `${said(dayOf(session.start_at))}, ${clock(session.start_at).replace(/\u202f/g, ' ')}${whose}${open}`
    : 'none booked';
  const text = () =>
    [
      ...lines,
      habits
        ? `Check-ins, newest first: ${told.join('; ') || (checkIns.length > 0 ? 'in Clients' : 'none in the last 30 days')}.`
        : `Check-ins: ${NOT_SHARED}`,
      `Next session with the coach: ${booked}.`,
    ].join('\n');
  // Too long: the oldest check-ins go first. Everything above them is bounded, so the food limits always stay.
  while (text().length > COACH_CLIENT_BLOCK_MAX && told.length > 0) told.pop();
  // As macros.service.ts refuses it: no number under maintenance for a client held for health or age.
  const known = client.profile && resolveMacroInputs(client.profile, now);
  const screening_yes = client.onboarding_intake?.screening_any_yes === true;
  const m = known?.ok ? computeMacros({ ...known.inputs, goal: 'fat_loss', screening_yes }) : null;
  const held = m && (m.maintenance_hold || m.no_deficit_under_18);
  const heldAt = held ? Math.max(m.floor_kcal, m.tdee) : null;
  const floorKcal = heldAt ?? calorieFloorKcal(client.profile?.sex);
  return { text: text(), loggedKcal, floorKcal, heldAt };
}
