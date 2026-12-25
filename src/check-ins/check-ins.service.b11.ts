import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { authorReadableBy } from '../common/count-rule';
import { notInBlockWith } from '../messaging/block-pair';
import { PrismaService } from '../prisma.service';
import { PtmService } from '../ptm/ptm.service';
import { CoachAlertsService } from '../coach/coach-alerts.service';
import { ClientAIContextService } from '../ai/client-ai-context.service';
import { isCoachReviewedAtEnabled } from '../roman/coach-reviewed.feature';
import { ConsentScope, ConsentService } from '../consent/consent.service';
import { weightIfShared } from '../consent/coach-sharing-gate';
import { answered, holding, keptAsks, misfit, readCard } from './check-in-questions';
import type { CheckInAskDto, CreateCheckInDto, ListCheckInsQueryDto } from './check-ins.dto';
import { checkInForApp } from './soreness';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 365;
// Spec §B.2: coach-side check-in listing defaults to the last 30 days when no
// `from` is supplied. Value mirrors the 30-day window used by getClientSummary.
const COACH_DEFAULT_WINDOW_DAYS = 30;

// Streak window — how many recent check-in dates we read to count the
// consecutive-day streak (the client's streak and the PTM signals). A year, so
// the days the client sees stay true past the 30-day milestone and the
// timeline's 60- and 90-day wins can fire (60 rows capped every streak at 60).
const PTM_STREAK_LOOKBACK = 366;
// ROMAN-EXTRAS R3 (owner #161-2 op 1): the Roman streak card's tiers.
const STREAK_MILESTONES = [3, 7, 30] as const;
export type CheckInStreak = { days: number; milestone: (typeof STREAK_MILESTONES)[number] | null };
// A save with `ask` waits for the client's row as long as its neighbours do (common/give-to-several.ts).
const SAVE_LIMITS = { maxWait: 10_000, timeout: 15_000 };
// PTM miss threshold — emit checkin_miss only when the latest check-in is at
// least this many calendar days behind today. Below the threshold the gap is
// noise.
const PTM_MISS_MIN_DAYS = 3;

// Phase 6B emitter thresholds
// consecutive_misses: fire when the client has missed 3+ consecutive check-ins
// (i.e. the gap between the most recent check-in and today is ≥ 3 days).
// Per the brief: "3+ consecutive missed check-ins."
const CONSECUTIVE_MISSES_THRESHOLD = 3;
// streak_dropped: fire when the previous streak was 7+ and the current computed
// streak has fallen to 0 (client broke a week-long streak). We approximate the
// prior streak by looking at the history starting from index 1 (skipping the
// just-upserted entry).
const STREAK_DROP_PRIOR_MIN = 7;

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// CHECKIN-KEPT-BE: how long a check-in of a package is offered, and how many of them are looked through.
const ASK_OPEN_MS = 7 * ONE_DAY_MS;
const ASK_LOOKBACK = 50;
const MESSAGE_ID = /^[\w-]{1,64}$/;

const refused = (code: string, message: string, question?: string) =>
  new BadRequestException({ error: code, code, message, question });

@Injectable()
export class CheckInsService {
  constructor(
    private prisma: PrismaService,
    private ptm: PtmService,
    @Optional() private readonly coachAlerts?: CoachAlertsService,
    // M2 — bust the AI context cache after check-in writes.
    @Optional() private readonly aiContext?: ClientAIContextService,
    // CF-SHARE-GATE-128: gates the coach read below. Deliberately NOT
    // @Optional: ConsentModule is @Global, so DI always injects it and boot
    // fails if it ever cannot. Only positional unit tests omit it.
    private readonly consent?: ConsentService,
  ) {}

  // ---- helpers ----

  private clampLimit(limit?: number): number {
    if (!limit || limit <= 0) return DEFAULT_LIMIT;
    return Math.min(limit, MAX_LIMIT);
  }

  // Parse an ISO-8601 date and collapse to midnight UTC so the unique
  // (user_id, date) constraint treats "2026-04-24" and "2026-04-24T13:00:00Z"
  // as the same calendar day. Returns undefined for unparseable input —
  // DTO-level @IsISO8601() is the first defense; this is just a safety net.
  private parseDay(value: string): Date | undefined {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return undefined;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }

  private async assertClientOfCoach(
    coachId: string,
    clientId: string,
    notFound = 'Client not found',
  ) {
    const client = await this.prisma.user.findFirst({
      where: { id: clientId, coach_id: coachId, role: 'student' },
      select: { id: true },
    });
    if (!client) throw new NotFoundException(notFound);
    return client;
  }

  // CF-SHARE-GATE-128, #SHARE-JOIN: ConsentService's one rule (the client's coach
  // now; a sub-coach during an open delegation). The owner account reads all.
  private async checkInsShared(
    coachId: string,
    clientId: string,
    callerRole?: string,
  ): Promise<boolean> {
    if (!this.consent) return true;
    return this.consent.coachCanAccess(
      coachId,
      clientId,
      ConsentScope.FITNESS_HABITS_PROGRESS,
      callerRole,
    );
  }

  // ---- client writes ----

  // Upsert one check-in per (client, date). `coach_id` is denormalized from
  // the client's *current* coach at creation time so the coach's timeline
  // still shows the check-in even if the client later switches coaches
  // (spec §B.1). On update we deliberately do NOT rewrite coach_id — it
  // stays pinned to the coach-of-record when the check-in was first created.
  async upsertForClient(clientId: string, dto: CreateCheckInDto) {
    const day = this.parseDay(dto.date);
    if (!day) {
      // Should not happen given @IsISO8601() in the DTO, but keeps the
      // service defensible when called programmatically from tests.
      throw new NotFoundException('Invalid date');
    }

    const me = await this.prisma.user.findUnique({
      where: { id: clientId },
      select: { coach_id: true },
    });
    const coachId = me?.coach_id ?? null;

    const updateData: {
      mood?: number | null;
      energy?: number | null;
      sleep_hours?: number | null;
      weight_kg?: number | null;
      notes?: string | null;
    } = {};
    if (dto.mood !== undefined) updateData.mood = dto.mood;
    if (dto.energy !== undefined) updateData.energy = dto.energy;
    if (dto.sleep_hours !== undefined) updateData.sleep_hours = dto.sleep_hours;
    if (dto.weight_kg !== undefined) updateData.weight_kg = dto.weight_kg;
    if (dto.notes !== undefined) updateData.notes = dto.notes;

    const save = (
      db: Pick<Prisma.TransactionClient, 'checkIn'>,
      kept: Pick<Prisma.CheckInUncheckedCreateInput, 'answers' | 'reviewed_by_coach'> = {},
    ) =>
      db.checkIn.upsert({
        where: {
          CheckIn_user_id_date_key: { user_id: clientId, date: day },
        },
        create: {
          user_id: clientId,
          coach_id: coachId,
          date: day,
          mood: dto.mood ?? null,
          energy: dto.energy ?? null,
          sleep_hours: dto.sleep_hours ?? null,
          weight_kg: dto.weight_kg ?? null,
          notes: dto.notes ?? null,
          // The column needs a number and the app does not ask: 0 means "not
          // asked", never "none". Readers go through askedSoreness (soreness.ts).
          soreness: 0,
          ...kept,
        },
        update: { ...updateData, ...kept },
      });
    const { ask } = dto;
    const row = ask
      ? await this.prisma.$transaction(async (tx) => {
          // CHECKIN-SAFE-BE: a new row needs the coach's row. The deletion of an account takes the coach's row,
          // then the clients' (account-deletion.service.ts), so a save does too, or each waits for the other.
          const kept = await this.keepAnswers(tx, clientId, day, ask);
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${coachId} FOR KEY SHARE`;
          return save(tx, kept);
        }, SAVE_LIMITS)
      : await save(this.prisma);

    // One read serves the streak in the reply and the PTM signals below.
    const recent = await this.recentCheckInDates(clientId);
    if (recent) this.emitPtmAfterUpsert(clientId, coachId, recent);
    // M2 — bust AI context cache so next chat sees the new check-in.
    this.aiContext?.invalidateForUser(clientId);

    return { ...checkInForApp(row), streak: recent && this.streakOn(recent, day) };
  }

  // ---- a coach's own questions (CHECKIN-KEPT-BE) ----

  // The check-ins of packages that the client's coach of now asked for in the chat, newest first: the one of
  // `messageId`, else those of the last 7 days. The message's card alone says what is asked. A block between
  // the client and the coach, or the author, hides them as it hides the chat.
  private async packageAsks(
    db: Pick<Prisma.TransactionClient, 'user' | 'coachMessage'>,
    clientId: string,
    messageId?: string,
  ) {
    if (messageId !== undefined && !MESSAGE_ID.test(messageId)) return [];
    const me = await db.user.findUnique({ where: { id: clientId }, select: { coach_id: true } });
    if (!me?.coach_id) return [];
    const rows = await db.coachMessage.findMany({
      where: {
        client_id: clientId,
        coach_id: me.coach_id,
        deleted_at: null,
        ...(messageId === undefined
          ? { created_at: { gte: new Date(Date.now() - ASK_OPEN_MS) } }
          : { id: messageId }),
        coach: notInBlockWith(clientId),
        AND: [authorReadableBy(clientId)],
        card: { is: { card_type: 'check_in', ref_id: { not: null } } },
      },
      orderBy: { created_at: 'desc' },
      take: ASK_LOOKBACK,
      select: { id: true, created_at: true, card: true },
    });
    return rows.flatMap(({ id, created_at, card }) => {
      const asked = readCard(card);
      return asked ? [{ id, sent_at: created_at, ...asked }] : [];
    });
  }

  // Without `messageId`: the newest one that no check-in of the client answers yet, or null. With it: that
  // one, answered or not, with the answers that stand and the day that holds them.
  async askForClient(clientId: string, messageId?: string) {
    const asks = await this.packageAsks(this.prisma, clientId, messageId);
    if (messageId !== undefined && !asks[0]) throw new NotFoundException('Check-in not found');
    const days = asks.length
      ? await this.prisma.checkIn.findMany({
          where: { user_id: clientId, OR: asks.map(({ id }) => holding(id)) },
          select: { date: true, answers: true },
        })
      : [];
    const held = new Map(
      days.flatMap(({ date, answers }) => keptAsks(answers).map((a) => [a.id, { ...a, date }])),
    );
    const ask = messageId === undefined ? asks.find(({ id }) => !held.has(id)) : asks[0];
    if (!ask) return { ask: null };
    const kept = held.get(ask.id);
    const date = kept?.date.toISOString().slice(0, 10) ?? null;
    return { ask: { ...ask, own: answered(ask.own, [], kept?.own), date } };
  }

  // What a save with `ask` changes in the row of `day`, inside the save's transaction. Nothing when every
  // answer stands already, or none was sent and another day holds them, so the coach's tick stays; else the
  // answers, and the tick is taken back.
  // The lock on the client's row puts two saves of one client in order: the first save of a day has no
  // check-in to lock, and answers given on another day than before move here from that day's row.
  private async keepAnswers(
    tx: Prisma.TransactionClient,
    clientId: string,
    day: Date,
    sent: CheckInAskDto,
  ) {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${clientId} FOR NO KEY UPDATE`;
    const [asked] = await this.packageAsks(tx, clientId, sent.id);
    if (!asked) {
      throw refused(
        'CHECK_IN_ASK_UNKNOWN',
        'This check-in has changed. Close it and open it again.',
      );
    }
    const wrong = misfit(asked.own, sent.own);
    if (wrong !== null) {
      throw refused('CHECK_IN_ANSWER_INVALID', 'One answer does not fit its question.', wrong);
    }

    const rows = await tx.checkIn.findMany({
      where: { user_id: clientId, OR: [{ date: day }, holding(asked.id)] },
      select: { id: true, date: true, answers: true },
    });
    const here = keptAsks(rows.find((row) => row.date.getTime() === day.getTime())?.answers);
    const elsewhere = rows.filter((row) => row.date.getTime() !== day.getTime());
    const stands = here.find((a) => a.id === asked.id);
    const moved = elsewhere.flatMap((row) => keptAsks(row.answers)).find((a) => a.id === asked.id);
    if (moved && !stands && !sent.own.length) return {};
    const own = answered(asked.own, sent.own, (stands ?? moved)?.own);
    for (const row of elsewhere) {
      const asks = keptAsks(row.answers).filter((a) => a.id !== asked.id);
      const answers = asks.length ? { asks } : Prisma.DbNull;
      await tx.checkIn.update({ where: { id: row.id }, data: { answers }, select: { id: true } });
    }
    if (stands && own.every((a, i) => a.value === stands.own[i]?.value)) return {};

    const kept = { id: asked.id, piece: asked.piece, at: new Date().toISOString(), own };
    const asks = stands ? here.map((a) => (a.id === asked.id ? kept : a)) : [...here, kept];
    return { answers: { asks }, reviewed_by_coach: false };
  }

  // The newest check-in dates (up to `upTo` when given), newest first. Null
  // when the read fails: the check-in itself is already saved, so a failure
  // here must not bubble.
  private async recentCheckInDates(clientId: string, upTo?: Date): Promise<Date[] | null> {
    try {
      const rows = await this.prisma.checkIn.findMany({
        where: { user_id: clientId, ...(upTo ? { date: { lte: upTo } } : {}) },
        orderBy: { date: 'desc' },
        take: PTM_STREAK_LOOKBACK,
        select: { date: true },
      });
      return rows.map((r) => r.date);
    } catch {
      return null;
    }
  }

  // ROMAN-EXTRAS R3: the run of consecutive check-in days ending on `day`, the
  // client's own calendar day as the app sent it (so the server's clock and
  // time zone never move it). The milestone is set only on the day the run
  // reaches exactly 3, 7 or 30.
  private streakOn(dates: Date[], day: Date): CheckInStreak {
    const upTo = dates.filter((d) => this.midnightUtc(d).getTime() <= day.getTime());
    const endsOnDay = upTo[0] && this.midnightUtc(upTo[0]).getTime() === day.getTime();
    const days = endsOnDay ? this.computeStreak(upTo) : 0;
    return { days, milestone: STREAK_MILESTONES.find((m) => m === days) ?? null };
  }

  // PTM signal emission. Fire-and-forget: from the recent check-in dates,
  // compute consecutive-day streak, and emit checkin_streak.
  // If the gap from the most recent prior check-in to today exceeds the miss
  // threshold, emit checkin_miss with the gap length.
  //
  // Phase 6B alert emitters (only when coachAlerts is injected and coachId
  // is non-null):
  //   * consecutive_misses — fired when gap ≥ CONSECUTIVE_MISSES_THRESHOLD
  //   * streak_dropped     — fired when priorStreak ≥ 7 and newStreak = 0
  //
  // Failures here MUST NOT bubble — the upsert has already succeeded.
  private emitPtmAfterUpsert(clientId: string, coachId: string | null, recent: Date[]): void {
    try {
      const streak = this.computeStreak(recent);
      this.ptm.emit(clientId, 'checkin_streak', streak);

      const today = this.midnightUtc(new Date());
      const latest = recent[0];
      if (latest) {
        const gap = Math.floor((today.getTime() - this.midnightUtc(latest).getTime()) / ONE_DAY_MS);
        if (gap >= PTM_MISS_MIN_DAYS) {
          this.ptm.emit(clientId, 'checkin_miss', gap);

          // Phase 6B — consecutive_misses alert emitter.
          if (this.coachAlerts && coachId && gap >= CONSECUTIVE_MISSES_THRESHOLD) {
            void this.maybeFireConsecutiveMissesAlert(clientId, coachId, gap);
          }
        }
      }

      // Phase 6B — streak_dropped alert emitter.
      if (this.coachAlerts && coachId) {
        const priorStreak = this.computeStreak(recent.slice(1));
        if (priorStreak >= STREAK_DROP_PRIOR_MIN && streak === 0) {
          void this.maybeFireStreakDroppedAlert(clientId, coachId, priorStreak);
        }
      }
    } catch {
      // Swallow — PtmService.emit is already fire-and-forget; the upsert has
      // already succeeded.
    }
  }

  /**
   * Phase 6B — emit consecutive_misses alert.
   * Dedup (24h per coach+client+type) lives in CoachAlertsService.createAlert.
   * This method is fire-and-forget — any thrown exception is swallowed.
   */
  private async maybeFireConsecutiveMissesAlert(
    clientId: string,
    coachId: string,
    missCount: number,
  ): Promise<void> {
    try {
      await this.coachAlerts!.createAlert({
        coachId,
        clientId,
        alertType: 'consecutive_misses',
        severity: 'warning',
        message: `Client has missed ${missCount} consecutive check-ins`,
        payload: { consecutive_miss_days: missCount },
      });
    } catch {
      // Alert failures must never surface to the caller.
    }
  }

  /**
   * Phase 6B — emit streak_dropped alert.
   * Fires when a client's streak fell from ≥ 7 to 0.
   * Dedup (24h per coach+client+type) lives in CoachAlertsService.createAlert.
   * This method is fire-and-forget — any thrown exception is swallowed.
   */
  private async maybeFireStreakDroppedAlert(
    clientId: string,
    coachId: string,
    priorStreak: number,
  ): Promise<void> {
    try {
      await this.coachAlerts!.createAlert({
        coachId,
        clientId,
        alertType: 'streak_dropped',
        severity: 'info',
        message: `Client's check-in streak dropped from ${priorStreak} days to 0`,
        payload: { prior_streak: priorStreak, new_streak: 0 },
      });
    } catch {
      // Alert failures must never surface to the caller.
    }
  }

  private midnightUtc(d: Date): Date {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }

  // Count consecutive calendar days starting from the most recent date and
  // walking backwards. `dates` must already be sorted desc.
  private computeStreak(dates: Date[]): number {
    if (dates.length === 0) return 0;
    let streak = 1;
    let prev = this.midnightUtc(dates[0]);
    for (let i = 1; i < dates.length; i++) {
      const cur = this.midnightUtc(dates[i]);
      const gap = Math.round((prev.getTime() - cur.getTime()) / ONE_DAY_MS);
      if (gap === 1) {
        streak++;
        prev = cur;
      } else {
        break;
      }
    }
    return streak;
  }

  // Client reads their own check-ins. `from`/`to` are inclusive-exclusive
  // ISO-8601 bounds on the date column; defaults return every check-in the
  // client has (bounded by `limit`).
  async listForClient(clientId: string, query: ListCheckInsQueryDto) {
    const limit = this.clampLimit(query.limit);
    const from = query.from ? this.parseDay(query.from) : undefined;
    const to = query.to ? this.parseDay(query.to) : undefined;

    const stored = await this.prisma.checkIn.findMany({
      where: {
        user_id: clientId,
        ...(from || to
          ? {
              date: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      },
      orderBy: { date: 'desc' },
      take: limit,
    });
    const rows = stored.map((row) => checkInForApp(row));
    // ROMAN-EXTRAS R3: a one-day read (from = to, how the app asks for today's
    // row) carries the streak on that day's row.
    const [dayRow] = rows;
    if (!dayRow || !from || from.getTime() !== to?.getTime()) return rows;
    const recent = await this.recentCheckInDates(clientId, from);
    return [{ ...dayRow, streak: recent && this.streakOn(recent, from) }];
  }

  // Single check-in by id. 404 if not theirs — foreign-ownership returns the
  // same 404 as missing so callers can't probe.
  async getOneForClient(clientId: string, id: string) {
    const row = await this.prisma.checkIn.findFirst({
      where: { id, user_id: clientId },
    });
    if (!row) throw new NotFoundException('Check-in not found');
    return checkInForApp(row);
  }

  // ---- coach reads ----

  // Coach reads a specific client's check-ins. Default window is the last
  // 30 days when `from` is omitted (spec §B.2). We use the client's *current*
  // coach relationship to authorize — see spec §B.1: historical check-ins
  // are attached to the coach-of-record via coach_id, but the auth check
  // here is about current ownership of the client record.
  async listForClientByCoach(
    coachId: string,
    clientId: string,
    query: ListCheckInsQueryDto,
    callerRole?: string,
  ) {
    await this.assertClientOfCoach(coachId, clientId);
    // Not shared = an empty list, the same rule as the coach timeline's
    // check-in slice.
    if (!(await this.checkInsShared(coachId, clientId, callerRole))) return [];
    const limit = this.clampLimit(query.limit);

    let from = query.from ? this.parseDay(query.from) : undefined;
    const to = query.to ? this.parseDay(query.to) : undefined;
    if (!from) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - COACH_DEFAULT_WINDOW_DAYS);
      from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }

    const rows = await this.prisma.checkIn.findMany({
      where: {
        user_id: clientId,
        date: {
          gte: from,
          ...(to ? { lte: to } : {}),
        },
      },
      orderBy: { date: 'desc' },
      take: limit,
    });
    // C8-S: a check-in's weight follows the Weigh-ins switch, not this one.
    const weighIns =
      !this.consent ||
      (await this.consent.coachCanAccess(
        coachId,
        clientId,
        ConsentScope.FITNESS_BODY_METRICS,
        callerRole,
      ));
    return rows.map((row) => checkInForApp(weightIfShared(row, weighIns)));
  }

  // ---- coach review (ED.6) ----

  // ED.6 — mark a single check-in as reviewed by the coach. Re-stamps
  // `coach_reviewed_at` to now() (most-recent semantics, brief §Write paths)
  // and flips the long-standing `reviewed_by_coach` acknowledgement flag in the
  // same write so the existing coach-dashboard "needs review" counters and the
  // new client-facing CompetencePill stay consistent.
  //
  // GATED on FEATURE_ROMAN_COACH_REVIEWED_AT: while the flag is OFF the
  // `coach_reviewed_at` column is left untouched (stays NULL) so the pill never
  // renders — the feature is invisible until the operator flips the flag. The
  // `reviewed_by_coach` acknowledgement flag is INDEPENDENT of ED.6 (it predates
  // this lane and drives the dashboard), so it is always written regardless of
  // the flag — turning ED.6 off must not regress the existing review workflow.
  //
  // Authorized like the list route: the caller must be the client's current
  // coach and the client must share check-ins. The check-in's own coach_id is
  // not used: it stays pinned to the coach at creation time. A missing
  // check-in, another client's check-in, or sharing off all get the same 404
  // (no probing). Each call just re-stamps now(), so concurrent reviews cannot
  // race. Returns only the review fields, not the client's answers.
  async markReviewedByCoach(
    coachId: string,
    clientId: string,
    checkInId: string,
    callerRole?: string,
  ) {
    await this.assertClientOfCoach(coachId, clientId, 'Check-in not found');
    const row = await this.prisma.checkIn.findFirst({
      where: { id: checkInId, user_id: clientId },
      select: { id: true },
    });
    if (!row || !(await this.checkInsShared(coachId, clientId, callerRole))) {
      throw new NotFoundException('Check-in not found');
    }
    const flagOn = isCoachReviewedAtEnabled();
    return this.prisma.checkIn.update({
      where: { id: checkInId },
      data: {
        reviewed_by_coach: true,
        ...(flagOn ? { coach_reviewed_at: new Date() } : {}),
      },
      select: { id: true, reviewed_by_coach: true, coach_reviewed_at: true },
    });
  }
}
