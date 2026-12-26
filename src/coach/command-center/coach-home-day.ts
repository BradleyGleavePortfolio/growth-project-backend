/**
 * HOME-BE (#161-9, #161-10): the coach Home's day, returned under `home` by
 * GET /coach/command-center/overview?include=home.
 *
 *   wins     this week's wins of the coach's clients now, newest first: a
 *            check-in streak milestone, a new lifting best, the goal weight
 *            reached. `count` is exact; `items` holds the newest 50.
 *   rings    today's counts: check-ins reviewed / submitted, client messages
 *            answered / received, and Needs-you clients contacted out of up
 *            to 5, with the ids of every Needs-you client contacted today
 *            (REACHED-TODAY: the phone marks those Reach-outs rows).
 *
 * The week (Monday to Sunday) and the day are the coach's own, in the coach's
 * zone. Every read is scoped by the caller's roster now and the sharing gate
 * (CommandCenterService.resolveScope + sharedWith), so another coach, and a
 * moved client's former coach, read none of it. No words are composed for the
 * coach to see; `draft.message` is the request the phone forwards to Roman
 * (POST /ai/gateway/invoke, capability draft.coach_message), never shown.
 *
 * Queries (all bounded by the roster and indexed): check-ins 1, client
 * messages today 1, coach replies today 1, nudges today 1, streak signals 1,
 * lifting bests 1, goal weights 1, client names 1 (only when there are wins),
 * blocks 1 (#168-4: a client in a block with the coach gets no reach-out or win draft).
 */
import type { PrismaService } from '../../prisma.service';
import { sanitizePromptInput } from '../../ai/utils/sanitize-prompt-input';
import { clientWeek } from '../client-week';
import { countedClients, countedMessagesFor } from '../../common/count-rule';
import { clientForCoach } from '../../common/person-name';
import { rowsOfSaved } from '../../workout/same-exercise';

/** The newest wins returned; `count` still counts every win this week. */
export const HOME_WINS_MAX = 50;
/** Reach-outs aims at up to five Needs-you clients a day (fewer if fewer need you). */
export const REACH_OUT_GOAL_MAX = 5;
/** A lifting best beats the client's top set of that lift in this many weeks before this week. */
export const LIFT_HISTORY_WEEKS = 52;
/** The client timeline's streak milestones (TimelineService.STREAK_THRESHOLDS). */
export const STREAK_MILESTONES = [7, 14, 30, 60, 90];

/** What the phone sends to POST /ai/gateway/invoke for Roman's congratulations draft. */
export interface HomeWinDraft {
  capability: 'draft.coach_message';
  subject_user_id: string;
  message: string;
}

/** What each kind of win carries beyond the common fields. */
export type HomeWinFacts =
  | { kind: 'checkin_streak'; streak_days: number }
  | { kind: 'lifting_best'; exercise: string; weight_lbs: number; reps: number }
  | { kind: 'goal_weight'; weight_lbs: number; goal_weight_lbs: number };

interface WinCommon {
  /** Stable per win: `<kind>:<source row id>`. */
  id: string;
  client_id: string;
  /** When the win happened (ISO instant). */
  at: string;
}

export type HomeWin = WinCommon & { client_name: string; draft: HomeWinDraft } & HomeWinFacts;

export interface CoachHomeDay {
  /** The coach's today, YYYY-MM-DD. */
  date: string;
  /** Monday of the coach's week, YYYY-MM-DD. */
  week_start: string;
  time_zone: string;
  wins: { count: number; items: HomeWin[] };
  rings: {
    check_ins: { reviewed: number; submitted: number };
    replies: { answered: number; received: number };
    /** `contacted_ids`: every Needs-you client reached today (all of them; `contacted` stops at `goal`). */
    reach_outs: { contacted: number; goal: number; contacted_ids: string[] };
  };
}

export interface HomeDayScope {
  /** The signed-in head or sub-coach. */
  coachId: string;
  /** The head coach: CoachMessage threads carry their id. */
  ownerCoachId: string;
  /** The caller's roster now. */
  clientIds: string[];
  /** Clients whose check-ins and habits the caller reads. */
  habits: string[];
  /** Clients whose workouts the caller reads. */
  workouts: string[];
  /** Clients whose body metrics the caller reads. */
  weighIns: string[];
  /** Needs you: the overview's at-risk clients (latest risk above green). */
  needsYou: string[];
}

type WinFact = WinCommon & HomeWinFacts;

/** A logged day (@db.Date) as Prisma takes it. */
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);
/** The day N days before `day` (both YYYY-MM-DD). */
const daysBefore = (day: string, n: number) =>
  new Date(asDate(day).getTime() - n * 86_400_000).toISOString().slice(0, 10);
const round1 = (n: number) => Math.round(n * 10) / 10;

function draftFor(win: WinFact): HomeWinDraft {
  const ask = 'Write a short, warm congratulations to this client';
  let message: string;
  if (win.kind === 'checkin_streak') {
    message = `${ask} for checking in ${win.streak_days} days in a row.`;
  } else if (win.kind === 'lifting_best') {
    // The lift name is client-typed: fenced, on one line, in quotes.
    const lift = sanitizePromptInput(win.exercise, 60)
      .replace(/\s+/g, ' ')
      .replace(/"/g, "'")
      .trim();
    message = `${ask} for a new best on "${lift || 'a lift'}" this week: ${win.weight_lbs} lb for ${win.reps} reps.`;
  } else {
    message = `${ask} for reaching their goal weight of ${win.goal_weight_lbs} lb this week.`;
  }
  return { capability: 'draft.coach_message', subject_user_id: win.client_id, message };
}

/** Check-in streak milestones reached this week, the first signal per client and milestone. */
async function streakWins(
  prisma: PrismaService,
  ids: string[],
  from: Date,
  now: Date,
): Promise<WinFact[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.clientSignal.findMany({
    where: {
      user_id: { in: ids },
      signal_type: 'checkin_streak',
      value: { in: STREAK_MILESTONES },
      recorded_at: { gte: from, lte: now },
    },
    orderBy: [{ recorded_at: 'asc' }, { id: 'asc' }],
    select: { id: true, user_id: true, value: true, recorded_at: true },
  });
  const seen = new Set<string>();
  const wins: WinFact[] = [];
  for (const r of rows) {
    const key = `${r.user_id}:${r.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    wins.push({
      id: `checkin_streak:${r.id}`,
      kind: 'checkin_streak',
      client_id: r.user_id,
      at: r.recorded_at.toISOString(),
      streak_days: r.value,
    });
  }
  return wins;
}

/** A client's top set of one saved name and id, this week or before it. */
interface TopSet {
  id: string;
  user_id: string;
  exercise_name: string;
  /** The saved name in lower case, as Postgres writes it. */
  lname: string;
  /** The saved id. */
  xid: string | null;
  w: number;
  r: number;
  at: Date;
  this_week: boolean;
}
/** With the rows of our list it counts for. */
type Lifted = TopSet & { rows: ReadonlySet<string> };

/**
 * Which sets are the lift a set is, by the rule of the client's exercise page (WorkoutService.getExerciseHistory).
 * The same row of our list, whatever name or id each was saved with (workout/same-exercise.ts); or the same saved id, or
 * that lift's sets with no id by name; a set with no id goes by its name. What the list does not hold has the last two only.
 * Another set is the same lift when it is filed under a key this one asks for: no set is compared with every other.
 */
const rowKeys = (set: Lifted) => [...set.rows].map((row) => `row ${row}`);
const filedUnder = (set: Lifted) => [
  ...rowKeys(set),
  `name ${set.lname}`,
  set.xid === null ? `no id ${set.lname}` : `id ${set.xid}`,
];
const asksFor = (set: Lifted) => [
  ...rowKeys(set),
  ...(set.xid === null ? [`name ${set.lname}`] : [`id ${set.xid}`, `no id ${set.lname}`]),
];

/** Whether a set of this week is the best of its lift with an earlier one to beat; `own` is one client's sets, best first. */
function newBestAmong(own: Lifted[]): (set: Lifted, place: number) => boolean {
  /** The place in `own` of the best set filed under each key. */
  const best = new Map<string, number>();
  const earlier = new Set<string>();
  own.forEach((set, place) => {
    for (const key of filedUnder(set)) {
      if (!best.has(key)) best.set(key, place);
      if (!set.this_week) earlier.add(key);
    }
  });
  return (set, place) => {
    const keys = asksFor(set);
    return (
      set.this_week &&
      keys.every((key) => (best.get(key) ?? place) >= place) &&
      keys.some((key) => earlier.has(key))
    );
  };
}

/**
 * New lifting bests this week, one per client and lift: the week's top set (the
 * heaviest weight with reps, more reps breaking a tie, as the phone's progress
 * screen ranks it) beats the client's top set of the same lift (asksFor) in the
 * LIFT_HISTORY_WEEKS before this week. A lift with no earlier set is not a best.
 * Weights count to a tenth of a pound, as the exercise page compares them
 * (summarizeExerciseSet), so 220.462 and 220.5 are a tie. 1e307 at most: ten times more is no number to Postgres.
 * The win shows the name its set was saved with.
 * One statement for all clients: this week's top set of each saved name and id,
 * and the earlier ones of only the clients who trained this week
 * (WorkoutSession(user_id, date), ExerciseSet(workout_id)), best first. The
 * names are matched here, since only our list knows which are one lift.
 */
async function liftingWins(
  prisma: PrismaService,
  ids: string[],
  weekStart: string,
  today: string,
): Promise<WinFact[]> {
  if (ids.length === 0) return [];
  const historyFrom = daysBefore(weekStart, LIFT_HISTORY_WEEKS * 7);
  const tops = await prisma.$queryRaw<TopSet[]>`
    WITH week AS (
      SELECT DISTINCT ON (ws."user_id", es."exercise_external_id", lower(es."exercise_name"))
             es."id", ws."user_id", es."exercise_name", lower(es."exercise_name") AS lname,
             es."exercise_external_id" AS xid, t.w, t.r, ws."created_at" AS at
        FROM "WorkoutSession" ws
        JOIN "ExerciseSet" es ON es."workout_id" = ws."id"
        CROSS JOIN LATERAL (
          SELECT floor(LEAST(u.w, 1e307) * 10 + 0.5) / 10 AS w, u.r
            FROM unnest(es."weight_per_set", es."reps_per_set") AS u(w, r)
           WHERE u.w >= 0.05 AND u.r > 0 ORDER BY 1 DESC, 2 DESC LIMIT 1
        ) t
       WHERE ws."user_id" = ANY(${ids}::text[])
         AND ws."date" >= ${weekStart}::date AND ws."date" <= ${today}::date
       ORDER BY ws."user_id", es."exercise_external_id", lower(es."exercise_name"),
                t.w DESC, t.r DESC, ws."created_at" ASC, es."id" ASC
    ),
    earlier AS (
      SELECT DISTINCT ON (ws."user_id", es."exercise_external_id", lower(es."exercise_name"))
             es."id", ws."user_id", es."exercise_name", lower(es."exercise_name") AS lname,
             es."exercise_external_id" AS xid, t.w, t.r, ws."created_at" AS at
        FROM "WorkoutSession" ws
        JOIN "ExerciseSet" es ON es."workout_id" = ws."id"
        CROSS JOIN LATERAL (
          SELECT floor(LEAST(u.w, 1e307) * 10 + 0.5) / 10 AS w, u.r
            FROM unnest(es."weight_per_set", es."reps_per_set") AS u(w, r)
           WHERE u.w >= 0.05 AND u.r > 0 ORDER BY 1 DESC, 2 DESC LIMIT 1
        ) t
       WHERE ws."user_id" IN (SELECT "user_id" FROM week)
         AND ws."date" >= ${historyFrom}::date AND ws."date" < ${weekStart}::date
       ORDER BY ws."user_id", es."exercise_external_id", lower(es."exercise_name"), t.w DESC, t.r DESC
    )
    SELECT *, true AS this_week FROM week
    UNION ALL
    SELECT *, false AS this_week FROM earlier
    -- A tie is not a new best: the earlier set comes first.
    ORDER BY w DESC, r DESC, this_week ASC, at ASC, "id" ASC`;
  const byClient = new Map<string, Lifted[]>();
  for (const top of tops) {
    const own = byClient.get(top.user_id) ?? [];
    own.push({ ...top, rows: rowsOfSaved(top.exercise_name, top.xid) });
    byClient.set(top.user_id, own);
  }
  return [...byClient.values()].flatMap((own) =>
    own.filter(newBestAmong(own)).map((top) => ({
      id: `lifting_best:${top.id}`,
      kind: 'lifting_best' as const,
      client_id: top.user_id,
      at: top.at.toISOString(),
      exercise: top.exercise_name,
      weight_lbs: round1(Number(top.w)),
      reps: Number(top.r),
    })),
  );
}

/**
 * Goal weight reached this week: the client's first weigh-in this week that
 * meets or crosses UserProfile.target_weight_lbs from their weigh-in before it
 * (from either side, so losing and gaining goals both count). A client with no
 * earlier weigh-in, or already at the goal, has no win. A client reaches it
 * once: no win when any weigh-in in the LIFT_HISTORY_WEEKS before was already
 * at or past the goal, so scale swings around it do not repeat the win.
 */
async function goalWins(
  prisma: PrismaService,
  ids: string[],
  weekStart: string,
  today: string,
): Promise<WinFact[]> {
  if (ids.length === 0) return [];
  const historyFrom = daysBefore(weekStart, LIFT_HISTORY_WEEKS * 7);
  const rows = await prisma.$queryRaw<
    Array<{ id: string; user_id: string; weight_lbs: number; goal: number; logged_at: Date }>
  >`
    SELECT DISTINCT ON (w."user_id") w."id", w."user_id", w."weight_lbs", p."target_weight_lbs" AS goal, w."logged_at"
      FROM "WeightLog" w
      JOIN "UserProfile" p ON p."user_id" = w."user_id"
      CROSS JOIN LATERAL (
        SELECT e."weight_lbs" FROM "WeightLog" e
         WHERE e."user_id" = w."user_id"
           AND (e."date", e."logged_at", e."id") < (w."date", w."logged_at", w."id")
         ORDER BY e."date" DESC, e."logged_at" DESC, e."id" DESC LIMIT 1
      ) prev
     WHERE w."user_id" = ANY(${ids}::text[])
       AND w."date" >= ${weekStart}::date AND w."date" <= ${today}::date
       AND p."target_weight_lbs" IS NOT NULL
       AND prev."weight_lbs" <> p."target_weight_lbs"
       AND (w."weight_lbs" - p."target_weight_lbs") * (prev."weight_lbs" - p."target_weight_lbs") <= 0
       -- Reached once: no earlier weigh-in in the window was already at or past the goal.
       AND NOT EXISTS (
         SELECT 1 FROM "WeightLog" e2
          WHERE e2."user_id" = w."user_id"
            AND e2."date" >= ${historyFrom}::date
            AND (e2."date", e2."logged_at", e2."id") < (w."date", w."logged_at", w."id")
            AND (e2."weight_lbs" - p."target_weight_lbs") * (prev."weight_lbs" - p."target_weight_lbs") <= 0
       )
     ORDER BY w."user_id", w."date", w."logged_at", w."id"`;
  return rows.map((r) => ({
    id: `goal_weight:${r.id}`,
    kind: 'goal_weight' as const,
    client_id: r.user_id,
    at: r.logged_at.toISOString(),
    weight_lbs: round1(Number(r.weight_lbs)),
    goal_weight_lbs: round1(Number(r.goal)),
  }));
}

type Rings = CoachHomeDay['rings'];

/**
 * Check-ins of these clients submitted in the coach's today, up to `now`: the
 * one rule of the ring and of the overview's active_today. The day bound (a
 * client's date is within two days of the coach's) keeps it on
 * CheckIn(user_id, date).
 */
export function checkInsToday(ids: string[], timeZone: string, now: Date) {
  const { today, todayFrom } = clientWeek(now, timeZone);
  return {
    user_id: { in: ids },
    date: { gte: asDate(daysBefore(today, 2)), lte: asDate(daysBefore(today, -2)) },
    logged_at: { gte: todayFrom, lte: now },
  };
}

/** Today's check-ins of clients who share them, and how many are reviewed. */
async function checkInRing(
  prisma: PrismaService,
  ids: string[],
  timeZone: string,
  now: Date,
): Promise<Rings['check_ins']> {
  if (ids.length === 0) return { reviewed: 0, submitted: 0 };
  const groups = await prisma.checkIn.groupBy({
    by: ['reviewed_by_coach'],
    where: checkInsToday(ids, timeZone, now),
    _count: { _all: true },
  });
  let reviewed = 0;
  let submitted = 0;
  for (const g of groups) {
    submitted += g._count._all;
    if (g.reviewed_by_coach) reviewed += g._count._all;
  }
  return { reviewed, submitted };
}

/** Replies and Reach-outs: today's client messages, the coach side's answers, and nudges. */
async function contactRings(
  prisma: PrismaService,
  scope: HomeDayScope,
  dayFrom: Date,
  now: Date,
  clientIds: string[],
): Promise<Pick<Rings, 'replies' | 'reach_outs'>> {
  const { ownerCoachId, needsYou } = scope;
  const goal = Math.min(REACH_OUT_GOAL_MAX, needsYou.length);
  // COUNT-DELETED-BE: the count rule (common/count-rule.ts): `clientIds` is the
  // roster loadHomeDay already ran through countedClients (a client in a block
  // with the coach either way adds nothing to Replies), and each message read
  // below takes countedMessagesFor (no deleted message, no author in a block).
  if (clientIds.length === 0) {
    return {
      replies: { answered: 0, received: 0 },
      reach_outs: { contacted: 0, goal, contacted_ids: [] },
    };
  }
  const today = { gte: dayFrom, lte: now };
  const [received, replies, nudges] = await Promise.all([
    // Messages a client sent in their thread with this coach today. A client
    // only ever sends in their own thread, so sender_id IN roster is "sent by
    // the client" (as the overview's unread count reads it).
    prisma.coachMessage.findMany({
      where: {
        coach_id: ownerCoachId,
        client_id: { in: clientIds },
        sender_id: { in: clientIds },
        ...countedMessagesFor(scope.coachId),
        created_at: today,
      },
      select: { client_id: true, created_at: true },
    }),
    // The coach side's latest message today per thread that a person sent (the
    // head, a sub-coach, or an approved Roman draft, which is sent as the
    // coach). Filtered before the latest is chosen: broadcast copies (one
    // message to many clients answers no one) and automated messages (the
    // coach welcome, package auto messages: CoachMessage.automated_by).
    prisma.coachMessage.findMany({
      where: {
        coach_id: ownerCoachId,
        client_id: { in: clientIds },
        sender_id: { notIn: clientIds },
        ...countedMessagesFor(scope.coachId),
        broadcast_delivery: { is: null },
        automated_by: null,
        created_at: today,
      },
      orderBy: [{ client_id: 'asc' }, { created_at: 'desc' }],
      distinct: ['client_id'],
      select: { client_id: true, created_at: true },
    }),
    goal === 0
      ? Promise.resolve([])
      : prisma.coachNudge.findMany({
          where: {
            coach_id: { in: [...new Set([scope.coachId, ownerCoachId])] },
            client_id: { in: needsYou },
            created_at: today,
          },
          distinct: ['client_id'],
          select: { client_id: true },
        }),
  ]);
  const lastReply = new Map<string, number>();
  for (const r of replies) if (r.client_id) lastReply.set(r.client_id, r.created_at.getTime());
  const answered = received.filter(
    (m) => m.client_id !== null && (lastReply.get(m.client_id) ?? 0) > m.created_at.getTime(),
  ).length;
  // Reached today: a coach-side message a person sent in the client's thread
  // (text, voice note, or an approved Roman draft; not a broadcast copy, an
  // automated message or a deleted one), or a nudge from this coach or the
  // head coach, in the coach's today.
  const nudged = new Set(nudges.map((n) => n.client_id));
  const contacted = needsYou.filter((id) => lastReply.has(id) || nudged.has(id));
  return {
    replies: { answered, received: received.length },
    reach_outs: { contacted: Math.min(contacted.length, goal), goal, contacted_ids: contacted },
  };
}

export async function loadHomeDay(
  prisma: PrismaService,
  scope: HomeDayScope,
  timeZone: string,
  now: Date,
): Promise<CoachHomeDay> {
  const week = clientWeek(now, timeZone);
  // #168-4: no reach-out or Roman win draft across a block (either way), and
  // (COUNT-DELETED-BE) no Replies count: one count-rule read per load.
  const counted = await countedClients(prisma, scope.coachId, scope.clientIds);
  const kept = new Set(counted);
  const blocked = new Set(scope.clientIds.filter((id) => !kept.has(id)));
  const needsYou = scope.needsYou.filter((id) => !blocked.has(id));
  const [checkIns, contact, streaks, bests, goals] = await Promise.all([
    checkInRing(prisma, scope.habits, timeZone, now),
    contactRings(prisma, { ...scope, needsYou }, week.todayFrom, now, counted),
    streakWins(prisma, scope.habits, week.from, now),
    liftingWins(prisma, scope.workouts, week.start, week.today),
    goalWins(prisma, scope.weighIns, week.start, week.today),
  ]);

  const facts = [...streaks, ...bests, ...goals]
    .filter((w) => !blocked.has(w.client_id))
    .sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? 1 : -1));
  const newest = facts.slice(0, HOME_WINS_MAX);
  const names = new Map<string, string>();
  if (newest.length > 0) {
    const rows = await prisma.user.findMany({
      where: { id: { in: [...new Set(newest.map((w) => w.client_id))] } },
      select: { id: true, name: true, email: true },
    });
    for (const r of rows) names.set(r.id, clientForCoach(r.name, r.email));
  }
  const items = newest.map(
    (w): HomeWin => ({ ...w, client_name: names.get(w.client_id) ?? '', draft: draftFor(w) }),
  );
  return {
    date: week.today,
    week_start: week.start,
    time_zone: timeZone,
    wins: { count: facts.length, items },
    rings: { check_ins: checkIns, ...contact },
  };
}
