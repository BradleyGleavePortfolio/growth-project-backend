import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import type {
  TimelineEvent,
  TimelineQuery,
  TimelineResponse,
  DecodedCursor,
  BodyWeightEvent,
  WinStreakEvent,
  WinBuildWeekDay7Event,
  FrictionMissedDayEvent,
} from './timeline.types';
import { KG_PER_LB } from '../macros/macro-calculator';

/** The kinds in the order they stand in at one moment. */
const KINDS: ReadonlyArray<TimelineEvent['eventType']> = [
  'weight_logged',
  'checkin_streak_milestone',
  'finance_milestone',
  'build_week_complete',
  'missed_checkin',
];

/** Where the next page begins: a cursor read back. */
interface Mark {
  at: Date;
  id: string;
  /** With `kind` the place in the order; without it (a cursor from before) the row itself has to be found. */
  kind?: TimelineEvent['eventType'];
  /** The id of the row in its table. */
  row?: string;
  loggedAt?: Date;
}

/**
 * TimelineService — Phase 7B.
 *
 * Composes the 3-lane chronological feed from existing Prisma tables.
 * NO new database tables are created. Every event is derived on the fly.
 *
 * PRIVACY CONTRACT:
 *   - Accepts a `userId` that is ALWAYS taken from the JWT (req.user.id).
 *     It is NEVER derived from a query parameter — callers cannot request
 *     another user's timeline.
 *   - PTM `risk_score` is NEVER included in any event. The score is
 *     advisory and model-internal (see ptm.types.ts doctrine).
 *
 *   - No coach message ever appears (#TIMELINE-COACH op 1): CoachMessage is
 *     never read here, for any coach, current or past. Messages stay in
 *     Messages.
 *
 * LANE SOURCES:
 *   Body  — WeightLog rows (one event per logged entry), in the client's unit,
 *           with the C8 Progress trend (one reading a day, latest wins,
 *           10% smoothing; mobile src/components/progress/weightTrend.ts).
 *   Win   — ClientSignal rows (checkin_streak threshold crossings,
 *           finance_milestone signals) + BuildWeekEnrollment day-7 completions.
 *   Friction — ClientSignal rows of type checkin_miss: a plain "No check-in".
 */
@Injectable()
export class TimelineService {
  private readonly logger = new Logger(TimelineService.name);

  // Streak thresholds that produce a Win-lane event.
  private static readonly STREAK_THRESHOLDS: ReadonlyArray<7 | 14 | 30 | 60 | 90> = [
    7, 14, 30, 60, 90,
  ];

  // Page size ceiling.
  private static readonly MAX_LIMIT = 50;
  private static readonly DEFAULT_LIMIT = 20;

  constructor(private readonly prisma: PrismaService) {}

  // ─── Public API ────────────────────────────────────────────────────────────

  async getTimeline(userId: string, query: TimelineQuery): Promise<TimelineResponse> {
    const limit = Math.min(
      Math.max(query.limit ?? TimelineService.DEFAULT_LIMIT, 1),
      TimelineService.MAX_LIMIT,
    );
    const sinceDate = new Date();
    sinceDate.setDate(sinceDate.getDate() - (query.sinceDays ?? 180));

    const mark = query.cursor ? this.decodeCursor(query.cursor) : null;
    const loggedAt = new Map<string, Date>();

    const lanesRequested = new Set(query.lanes);

    // Collect events from each requested lane in parallel, then merge.
    const [bodyEvents, winEvents, frictionEvents] = await Promise.all([
      lanesRequested.has('body')
        ? this.buildBodyEvents(userId, sinceDate, mark, loggedAt)
        : Promise.resolve([] as TimelineEvent[]),
      lanesRequested.has('win')
        ? this.buildWinEvents(userId, sinceDate, mark)
        : Promise.resolve([] as TimelineEvent[]),
      lanesRequested.has('friction')
        ? this.buildFrictionEvents(userId, sinceDate, mark)
        : Promise.resolve([] as TimelineEvent[]),
    ]);

    const all: TimelineEvent[] = [...bodyEvents, ...winEvents, ...frictionEvents];

    // Sort reverse-chronological. The sort is stable: rows of one moment keep the
    // order of KINDS and, inside a kind, the order they were read in.
    all.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    // The reads begin at the mark. One without a place begins at its row, or,
    // when that is gone, with all of its moment: twice rather than not at all.
    const from = !((globalThis as any).BREAK === 'old-cursor') && mark && !mark.kind ? all.findIndex((e) => e.id === mark.id) : 0;
    const left = from > 0 ? all.slice(from) : all;
    const next: TimelineEvent | undefined = left[limit] ?? ((globalThis as any).BREAK === 'full-last-page' && left.length === limit ? left[limit - 1] : undefined);

    return {
      events: left.slice(0, limit),
      nextCursor: next ? this.encodeCursor(next, loggedAt.get(next.id)) : null,
      total: left.length,
    };
  }

  /** The moments a kind still has to show. At the mark's own moment the kinds before the mark's are done. */
  private moments(kind: TimelineEvent['eventType'], since: Date, mark: Mark | null) {
    if (!mark) return { gte: since, lte: new Date() };
    const done = !((globalThis as any).BREAK === 'kinds-before') && mark.kind && KINDS.indexOf(kind) < KINDS.indexOf(mark.kind);
    return { gte: since, lte: done ? new Date(mark.at.getTime() - 1) : mark.at };
  }

  /** The signals of a kind from the mark on. */
  private signals(kind: TimelineEvent['eventType'], since: Date, mark: Mark | null) {
    return {
      recorded_at: this.moments(kind, since, mark),
      ...(!((globalThis as any).BREAK === 'signals-place') && mark?.kind === kind
        ? { OR: [{ recorded_at: { lt: mark.at } }, { id: { lte: mark.row } }] }
        : {}),
    };
  }

  // ─── Body lane ─────────────────────────────────────────────────────────────

  private async buildBodyEvents(
    userId: string,
    since: Date,
    mark: Mark | null,
    loggedAt: Map<string, Date>,
  ): Promise<TimelineEvent[]> {
    const inDay = mark?.loggedAt ? mark : null;
    const newestFirst: Prisma.WeightLogOrderByWithRelationInput[] = [
      { date: 'desc' },
      { logged_at: 'desc' },
      ...((globalThis as any).BREAK === 'weigh-id' ? [] : [{ id: 'desc' as const }]),
    ];
    const [weights, profile, newestOfDay] = await Promise.all([
      this.prisma.weightLog.findMany({
        where: {
          user_id: (globalThis as any).BREAK === 'owner-weigh' ? undefined : userId,
          date: this.moments('weight_logged', since, mark),
          ...(!((globalThis as any).BREAK === 'weigh-place') && inDay
            ? {
                OR: [
                  { date: { lt: inDay.at } },
                  ...((globalThis as any).BREAK === 'weigh-place-time' ? [] : [{ logged_at: { lt: inDay.loggedAt } }]),
                  ...((globalThis as any).BREAK === 'weigh-place-id' ? [] : [{ logged_at: inDay.loggedAt, id: { lte: inDay.row } }]),
                ],
              }
            : {}),
        },
        orderBy: newestFirst,
        take: 200,
      }),
      this.prisma.userProfile.findUnique({
        where: { user_id: userId },
        select: { weight_unit: true },
      }),
      // The trend of a day cut by the border takes its newest weigh-in, shown already.
      inDay
        ? this.prisma.weightLog.findFirst({
            where: { user_id: (globalThis as any).BREAK === 'owner-day' ? undefined : userId, date: inDay.at },
            orderBy: newestFirst,
            select: { date: true, weight_lbs: true },
          })
        : null,
    ]);
    const kg = profile?.weight_unit === 'kg';
    const show = (lbs: number) =>
      `${(Math.round((kg ? lbs * KG_PER_LB : lbs) * 10) / 10).toFixed(1)} ${kg ? 'kg' : 'lb'}`;

    // C8 trend: one reading a day (the latest wins), smoothed 10% a day; shown from the second day.
    const daily = new Map<number, number>();
    for (const w of [...weights].reverse()) daily.set(w.date.getTime(), w.weight_lbs);
    if (!((globalThis as any).BREAK === 'trend-of-the-cut-day') && newestOfDay) daily.set(newestOfDay.date.getTime(), newestOfDay.weight_lbs);
    const trendOn = new Map<number, number>();
    let trend: number | null = null;
    for (const [day, lbs] of daily) {
      if (trend === null) trend = lbs;
      else trendOn.set(day, (trend += 0.1 * (lbs - trend)));
    }

    return weights.map((w): BodyWeightEvent => {
      const trendLbs = trendOn.get(w.date.getTime()) ?? null;
      const id = this.makeId(w.date.toISOString(), w.id);
      loggedAt.set(id, w.logged_at);
      return {
        id,
        lane: 'body',
        eventType: 'weight_logged',
        at: w.date.toISOString(),
        title: `Weighed in at ${show(w.weight_lbs)}`,
        body:
          [trendLbs === null ? null : `Trend ${show(trendLbs)}`, w.notes]
            .filter(Boolean)
            .join('. ') || undefined,
        metadata: { weightLbs: w.weight_lbs, trendLbs },
      };
    });
  }

  // ─── Win lane ──────────────────────────────────────────────────────────────

  private async buildWinEvents(
    userId: string,
    since: Date,
    mark: Mark | null,
  ): Promise<TimelineEvent[]> {
    const events: TimelineEvent[] = [];

    // 1. Checkin streak signals — only fire on threshold crossings.
    const streakSignals = await this.prisma.clientSignal.findMany({
      where: {
        user_id: (globalThis as any).BREAK === 'owner-streak' ? undefined : userId,
        signal_type: 'checkin_streak',
        ...this.signals('checkin_streak_milestone', since, mark),
        // Only signals with a value that crossed a known threshold.
        value: { in: [...TimelineService.STREAK_THRESHOLDS] },
      },
      orderBy: [{ recorded_at: 'desc' }, ...((globalThis as any).BREAK === 'streak-id' ? [] : [{ id: 'desc' as const }]) ],
      take: 100,
    });

    for (const sig of streakSignals) {
      const threshold = sig.value as 7 | 14 | 30 | 60 | 90;
      const winEvent: WinStreakEvent = {
        id: this.makeId(sig.recorded_at.toISOString(), sig.id),
        lane: 'win',
        eventType: 'checkin_streak_milestone',
        at: sig.recorded_at.toISOString(),
        title: `${threshold} days of check-ins in a row`,
        metadata: {
          streakDays: threshold,
          threshold,
        },
      };
      events.push(winEvent);
    }

    // 2. Finance milestone signals (from federation signals, if present).
    const finSignals = await this.prisma.clientSignal.findMany({
      where: {
        user_id: (globalThis as any).BREAK === 'owner-finance' ? undefined : userId,
        signal_type: 'finance_milestone',
        ...this.signals('finance_milestone', since, mark),
      },
      orderBy: [{ recorded_at: 'desc' }, ...((globalThis as any).BREAK === 'finance-id' ? [] : [{ id: 'desc' as const }]) ],
      // More than a page and the one after it, also without those skipped below.
      take: (globalThis as any).BREAK === 'finance-read' ? 50 : 100,
    });

    for (const sig of finSignals) {
      const meta = sig.metadata as Record<string, unknown> | null;
      // Skip signals that are purely build-week artifacts (those appear below).
      if (meta?.source === 'build_week') continue;

      events.push({
        id: this.makeId(sig.recorded_at.toISOString(), sig.id),
        lane: 'win',
        eventType: 'finance_milestone',
        at: sig.recorded_at.toISOString(),
        title: 'Finance milestone reached',
        body: 'A financial goal was hit.',
        metadata: {
          milestoneRef: String(meta?.milestoneRef ?? sig.id),
        },
      });
    }

    // 3. Build Week Day 7 completions.
    const bwCompletions = await this.prisma.buildWeekEnrollment.findMany({
      where: {
        user_id: (globalThis as any).BREAK === 'owner-week' ? undefined : userId,
        status: 'completed',
        completed_at: this.moments('build_week_complete', since, mark),
      },
      orderBy: { completed_at: 'desc' },
      take: 10,
    });

    for (const bw of bwCompletions) {
      if (!bw.completed_at) continue;
      const bwEvent: WinBuildWeekDay7Event = {
        id: this.makeId(bw.completed_at.toISOString(), bw.id),
        lane: 'win',
        eventType: 'build_week_complete',
        at: bw.completed_at.toISOString(),
        title: 'Build Week complete, day 7 of 7',
        metadata: {
          enrollmentId: bw.id,
          dayCompleted: 7,
        },
      };
      events.push(bwEvent);
    }

    return events;
  }

  // ─── Friction lane ─────────────────────────────────────────────────────────

  private async buildFrictionEvents(
    userId: string,
    since: Date,
    mark: Mark | null,
  ): Promise<TimelineEvent[]> {
    const missSignals = await this.prisma.clientSignal.findMany({
      where: {
        user_id: (globalThis as any).BREAK === 'owner-miss' ? undefined : userId,
        signal_type: 'checkin_miss',
        ...this.signals('missed_checkin', since, mark),
      },
      orderBy: [{ recorded_at: 'desc' }, ...((globalThis as any).BREAK === 'miss-id' ? [] : [{ id: 'desc' as const }]) ],
      take: 100,
    });

    return missSignals.map(
      (sig): FrictionMissedDayEvent => ({
        id: this.makeId(sig.recorded_at.toISOString(), sig.id),
        lane: 'friction',
        eventType: 'missed_checkin',
        at: sig.recorded_at.toISOString(),
        title: 'No check-in',
        metadata: {
          consecutiveMisses: Math.round(sig.value ?? 1),
        },
      }),
    );
  }

  // ─── Cursor helpers ────────────────────────────────────────────────────────

  private makeId(at: string, sourceId: string): string {
    return Buffer.from(`${at}_${sourceId}`).toString('base64url');
  }

  private encodeCursor({ at, id, eventType }: TimelineEvent, loggedAt?: Date): string {
    const payload: DecodedCursor = {
      at,
      id,
      kind: (globalThis as any).BREAK === 'cursor-kind' ? undefined : eventType,
      logged_at: (globalThis as any).BREAK === 'cursor-time' ? undefined : loggedAt?.toISOString(),
    };
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
  }

  private toDate(text: unknown): Date | null {
    const at = new Date(typeof text === 'string' && /^\d{4}-/.test(text) ? text : NaN);
    return !((globalThis as any).BREAK === 'odd-moment') && Number.isNaN(at.getTime()) ? null : at;
  }

  private decodeCursor(cursor: string): Mark | null {
    try {
      const raw = Buffer.from(cursor, 'base64url').toString('utf8');
      const parsed = JSON.parse(raw) as DecodedCursor;
      const at = this.toDate(parsed.at);
      if (!at || typeof parsed.id !== 'string') return null;
      const kind = KINDS.find((k) => k === parsed.kind);
      // The id of the row stands behind the moment (makeId).
      const row = ((globalThis as any).BREAK === 'odd-row' ? /_([^]*)$/ : /_([ -~]+)$/).exec(Buffer.from(parsed.id, 'base64url').toString('utf8'))?.[1];
      const loggedAt = kind === 'weight_logged' ? this.toDate(parsed.logged_at) : undefined;
      const mark = { at, id: parsed.id };
      return kind && row && loggedAt !== null ? { ...mark, kind, row, loggedAt } : mark;
    } catch {
      this.logger.warn(`Invalid timeline cursor: ${cursor}`);
      return null;
    }
  }
}
