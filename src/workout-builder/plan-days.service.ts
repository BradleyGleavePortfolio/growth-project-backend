import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { zonedWallTimeToUtc } from '../broadcasts/tz';
import { clientWeek } from '../coach/client-week';
import { NotificationsService } from '../notifications/notifications.service';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { openFromToday, plannedDay } from '../workout/planned-day';
import {
  aloneIsNormal,
  changesOf,
  dayText,
  isKnownKey,
  isWhole,
  keyOf,
  leavesAll,
  type PlanDayEdits,
  placedRows,
  readEdits,
  takenBack,
  versionText,
  withNewNote,
  withNewNumbers,
} from './plan-day-edits';
import { changeFor } from './plan-day-later';
import type { SavePlanDayDto, UndoPlanDaysDto } from './plan-days.dto';
import { alternativesOf } from './plan-exercise-fields';
import {
  type AssignmentExerciseRow,
  parseAssignmentRows,
  ROMAN_APPLIED_PROPOSALS,
  romanAdjustedSets,
  WorkoutBuilderService,
} from './workout-builder.service';
import { tellWorkoutChange } from './workout-change-notice';

const DAY_MS = 86_400_000;
/** Days ahead sent in one answer. */
const AHEAD_MAX = 200;
const IN_ORDER: Prisma.ClientWorkoutAssignmentOrderByWithRelationInput[] = [
  { scheduled_for: 'asc' },
  { id: 'asc' },
];
/** The plan's live rows: what an old day without a frozen copy shows. */
const LIVE = { exercises: { where: { archived_at: null } } } satisfies Prisma.WorkoutPlanSelect;
const WEEK_DAY = {
  ...{ id: true, scheduled_for: true, completed_at: true, skipped_at: true, client_note: true },
  workout_plan_id: true,
  snapshot: {
    select: { plan_name: true, plan_type: true, exercises_json: true, coach_edits_json: true },
  },
  adjustment_proposals: ROMAN_APPLIED_PROPOSALS,
  workout_plan: {
    select: {
      ...{ name: true, type: true, week_index: true, day_index: true, ...LIVE },
      program: { select: { id: true, name: true, weeks: true } },
    },
  },
} satisfies Prisma.ClientWorkoutAssignmentSelect;
type WeekDay = Prisma.ClientWorkoutAssignmentGetPayload<{ select: typeof WEEK_DAY }>;

type Caller = { id: string; role: string };
type RequestFrom = { ip: string | null; userAgent: string | null };

/** Why a day that is there is not changed now; the phone goes by the code and reads the week again. */
const REFUSALS = {
  day_changed: 'This day was changed somewhere else a moment ago.',
  day_done: 'This workout is finished, so it stays as it was.',
  day_left_out: 'The client left this workout out.',
};
const refused = (code: keyof typeof REFUSALS) =>
  new ConflictException({ code, message: REFUSALS[code] });

/** PLAN-DAYS: one client's planned days, for the coach who has the client now. */
@Injectable()
export class PlanDaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workoutBuilder: WorkoutBuilderService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /**
   * The Monday-to-Sunday week that holds `day` (none: today), in the zone getClientWeek finds, each day by the rule of
   * plannedDay: so the read takes a day more on both sides. An unknown client (404) and one the caller does not coach
   * now (403) are refused before anything else is read.
   */
  async readWeek(caller: Caller, clientId: string, day: string | undefined, from: RequestFrom) {
    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },
      ...{ targetUserId: clientId, targetType: 'user', targetId: clientId },
      ...from,
      metadata: { view: 'plan_days' },
    });

    const zone = await this.zoneOf(clientId, caller.id);
    const { today, todayFrom, dayOf } = clientWeek(new Date(), zone);
    const [y, m, d] = (day ?? today).split('-').map(Number);
    const week = clientWeek(zonedWallTimeToUtc(y, m, d, 12, 0, zone), zone);
    const nextMonday = dayOf(week.to);
    const around = {
      gte: new Date(week.from.getTime() - DAY_MS),
      lt: new Date(week.to.getTime() + DAY_MS),
    };
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: { client_id: clientId, scheduled_for: around },
      select: WEEK_DAY,
      orderBy: IN_ORDER,
    });
    return {
      week_start: week.start,
      today,
      // What this server can do with a day; the later parts add to it.
      can: ['save', 'later', 'undo'],
      days: rows
        .map((a) => ({ ...a, day: plannedDay(a.scheduled_for, dayOf) }))
        .filter((a) => a.day >= week.start && a.day < nextMonday)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map((a) => presentDay(a, today)),
      ...(await this.daysAhead(clientId, today, todayFrom, dayOf)),
    };
  }

  /**
   * One change of one day: its exercises, its note, or both; the change of the exercises goes on to each day of `also` it
   * fits (changeFor), and every other one is named in `stayed`. All or nothing, under the lock of all these rows, which
   * a finish, a move and a change by Roman wait for too: whoever comes second finds what the first one left. The number
   * of queries does not grow with the days, as a finish waits for them. The plans behind the days are never written.
   * `key` names the change, so the same tap again is answered and changes nothing.
   * After the commit the client is told (tellWorkoutChange) of the days THIS call wrote and that read differently now:
   * the answer to a repeated key names the same days, so it cannot say who wrote; `was`, the days before, does.
   */
  async saveDay(
    caller: Caller,
    clientId: string,
    id: string,
    sent: SavePlanDayDto,
    key: string,
    from: RequestFrom,
  ) {
    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);
    const also = sent.also ?? [];
    if (also.includes(id)) throw new BadRequestException('also: holds the day of the path itself');
    const ids = [id, ...also];
    const zone = await this.zoneOf(clientId, caller.id);
    const { today, dayOf } = clientWeek(new Date(), zone);
    const { saved, was } = await this.prisma.$transaction(async (tx) => {
      const found = await this.lockDays(tx, caller, clientId, ids);
      const a = found.find((d) => d.id === id);
      if (!a) throw new NotFoundException("This workout is no longer on the client's plan.");
      const later = also.flatMap((other) => found.find((d) => d.id === other) ?? []);
      const answer = (day: WeekDay, changed: string[], was = new Map<string, string>()) => ({
        saved: {
          change_id: key,
          day: presentDay({ ...day, day: plannedDay(day.scheduled_for, dayOf) }, today),
          changed,
          stayed: also.filter((other) => !changed.includes(other)),
        },
        was,
      });

      const { whole, ...day } = storedDay(a);
      if (isKnownKey(day.edits, key)) {
        const knows = later.filter((d) => isKnownKey(storedDay(d).edits, key));
        return answer(a, [id, ...knows.map((d) => d.id)]);
      }
      if (a.completed_at) throw refused('day_done');
      if (a.skipped_at) throw refused('day_left_out');
      if (!whole || versionText(day.rows, day.note) !== sent.version) throw refused('day_changed');

      const list = sent.exercises && placedRows(day.rows, sent.exercises);
      if (list === null) throw new BadRequestException('exercises: a number is not on this day');
      const exercises = list !== undefined && !leavesAll(day.rows, list);
      const noted = sent.note !== undefined && sent.note !== (day.note?.trim() || null);
      if (!exercises && !noted) return answer(a, []);

      const note = noted ? (sent.note ?? null) : day.note;
      const change = { id: key, by: caller.id, at: new Date().toISOString(), note };
      const next = exercises
        ? withNewNumbers(day, aloneIsNormal(list), change)
        : { rows: day.rows, edits: withNewNote(day, change) };
      if (!next) throw refused('day_changed');
      // An old day followed the shared plan until now: from here on it has a copy of its own, of the rows read above.
      const rows = exercises || !a.snapshot ? next.rows : undefined;
      if (!a.snapshot) await this.workoutBuilder.writeAssignmentSnapshot(tx, id, a.workout_plan_id);
      const writes = [{ id, rows, edits: next.edits }];
      const was = new Map<string, string>();
      /** Only a day that reads differently now is told; taken off and added again as it was is no news. */
      const tell = (day: string, before: string, after: string) => {
        if (before !== after) was.set(day, before);
      };
      tell(id, dayText(day.rows, day.note), dayText(next.rows, note));
      if (exercises) {
        const carry = changeFor(day.rows, list);
        for (const d of later) {
          const { whole: readable, ...stands } = storedDay(d);
          if (d.completed_at || d.skipped_at || !d.snapshot || !readable) continue;
          const its = carry(stands.rows, stands.edits);
          const out = its && withNewNumbers(stands, its, { ...change, note: stands.note });
          if (!out) continue;
          writes.push({ id: d.id, ...out });
          tell(d.id, dayText(stands.rows, stands.note), dayText(out.rows, stands.note));
        }
      }
      const changed = writes.map((w) => w.id);
      if ((globalThis as unknown as { LS_PER_DAY?: boolean }).LS_PER_DAY)
        for (const _day of writes) await tx.$queryRaw`SELECT 1 AS "one"`;
      const [snapshot] = await this.writeDays(tx, writes, id);
      if (noted) {
        await tx.clientWorkoutAssignment.update({ where: { id }, data: { client_note: note } });
      }
      await this.audit.writeTx(tx, {
        action: AuditAction.COACH_PLAN_DAY_CHANGED,
        ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },
        ...{ targetUserId: clientId, targetType: 'workout_assignment', targetId: id },
        ...from,
        metadata: { change_id: key, days: changed.length, exercises, note: noted },
      });
      return answer({ ...a, client_note: note, snapshot }, changed, was);
    });
    if (was.size > 0) {
      void tellWorkoutChange(this.prisma, this.notifications, { clientId, zone, was });
    }
    return saved;
  }

  /**
   * PLAN-DAYS-UNDO-BE: one change taken back from each day of `ids` that still stands as it left it (takenBack) and is
   * neither finished nor left out; every other one is named in `stayed`, with no word on why. A save like any other: its own
   * key, the same lock, one write for all days, one audit row, and the client is told as after a save.
   */
  async undo(
    caller: Caller,
    clientId: string,
    { change_id, ids }: UndoPlanDaysDto,
    key: string,
    from: RequestFrom,
  ) {
    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);
    // Every day would know this key already and read as taken back.
    if (key === change_id) throw new BadRequestException('change_id: is the key of this request');
    const zone = await this.zoneOf(clientId, caller.id);
    const was = new Map<string, string>();
    const back = await this.prisma.$transaction(async (tx) => {
      const found = await this.lockDays(tx, caller, clientId, ids);
      const known = found.filter((d) => isKnownKey(storedDay(d).edits, key));
      if (known.length > 0) return known.map((d) => d.id);

      const by = { id: key, by: caller.id, at: new Date().toISOString() };
      const days = ids.flatMap((id) => {
        const d = found.find((other) => other.id === id);
        if (!d || d.completed_at || d.skipped_at) return [];
        const { whole, ...day } = storedDay(d);
        const next = whole ? takenBack(day, change_id, by) : null;
        return next ? [{ id, day, next }] : [];
      });
      if (days.length === 0) return [];
      const writes = days.map(({ id, day, next }) => ({
        ...{ id, edits: next.edits },
        rows: next.rows === day.rows ? undefined : next.rows,
      }));
      const notes = days.filter(({ day, next }) => next.note !== day.note);
      if ((globalThis as unknown as { LS_PER_DAY?: boolean }).LS_PER_DAY)
        for (const _day of writes) await tx.$queryRaw`SELECT 1 AS "one"`;
      await this.writeDays(tx, writes, days[0].id);
      // A change has a note for the day it was made on only, so this is one query at most.
      for (const { id, next } of notes) {
        await tx.clientWorkoutAssignment.update({
          where: { id },
          data: { client_note: next.note },
        });
      }
      const exercises = writes.some((w) => w.rows);
      await this.audit.writeTx(tx, {
        action: AuditAction.COACH_PLAN_DAY_CHANGED,
        ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },
        ...{ targetUserId: clientId, targetType: 'workout_assignment', targetId: days[0].id },
        ...from,
        metadata: {
          change_id: key,
          days: days.length,
          exercises,
          note: notes.length > 0,
          undo: true,
        },
      });
      for (const { id, day, next } of days) {
        const before = dayText(day.rows, day.note);
        if (before !== dayText(next.rows, next.note)) was.set(id, before);
      }
      return days.map((d) => d.id);
    });
    if (was.size > 0) {
      void tellWorkoutChange(this.prisma, this.notifications, { clientId, zone, was });
    }
    const went = (id: string) => back.includes(id);
    return { back: ids.filter(went), stayed: ids.filter((id) => !went(id)) };
  }

  /** The days of `ids` that are on this client's plan, as they stand, held until the transaction ends. */
  private async lockDays(
    tx: Prisma.TransactionClient,
    caller: Caller,
    clientId: string,
    ids: string[],
  ): Promise<WeekDay[]> {
    // In the order of their ids, so that two who lock several days never wait for each other in a ring.
    await tx.$queryRaw`
      SELECT "id" FROM "ClientWorkoutAssignment"
      WHERE "client_id" = ${clientId} AND "id" = ANY(${ids}::text[])
      ORDER BY "id" FOR UPDATE`;
    // Below the lock: a client who moved to another coach while this call waited is no longer this coach's.
    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);
    return tx.clientWorkoutAssignment.findMany({
      where: { id: { in: ids }, client_id: clientId },
      select: WEEK_DAY,
    });
  }

  /** Writes the copies of these days in one statement, without `rows` the edits alone, and gives back the one of `id`. */
  private writeDays(
    tx: Prisma.TransactionClient,
    writes: { id: string; rows?: AssignmentExerciseRow[]; edits: PlanDayEdits }[],
    id: string,
  ) {
    // Sent as text: in a JSON value Prisma rounds a weight to 16 digits.
    return tx.$queryRaw<NonNullable<WeekDay['snapshot']>[]>`
      WITH saved AS (
        UPDATE "ClientWorkoutAssignmentSnapshot" AS s
        SET "exercises_json" = COALESCE(w."rows", s."exercises_json"), "coach_edits_json" = w."edits"
        FROM jsonb_to_recordset(${JSON.stringify(writes)}::jsonb)
          AS w("id" text, "rows" jsonb, "edits" jsonb)
        WHERE s."assignment_id" = w."id"
        RETURNING s."assignment_id", s."plan_name", s."plan_type", s."exercises_json", s."coach_edits_json")
      SELECT "plan_name", "plan_type", "exercises_json", "coach_edits_json"
      FROM saved WHERE "assignment_id" = ${id}`;
  }

  /** The zone getClientWeek finds: the client's, else the caller's, else Pacific. */
  private async zoneOf(clientId: string, callerId: string): Promise<string> {
    return (
      (await resolveRecipientTimeZone(this.prisma, clientId)) ??
      (await resolveRecipientTimeZone(this.prisma, callerId)) ??
      'America/Los_Angeles'
    );
  }

  /** The open days from today on (openFromToday). */
  private async daysAhead(
    clientId: string,
    today: string,
    todayFrom: Date,
    dayOf: (at: Date) => string,
  ) {
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: openFromToday(clientId, today, todayFrom),
      select: {
        ...{ id: true, scheduled_for: true, snapshot: { select: { exercises_json: true } } },
        workout_plan: { select: { program_id: true, day_index: true, ...LIVE } },
      },
      orderBy: IN_ORDER,
      take: AHEAD_MAX + 1,
    });
    const ahead = rows
      .map(({ id, scheduled_for, snapshot, workout_plan: plan }) => ({
        id,
        day: plannedDay(scheduled_for, dayOf),
        program_id: plan.program_id,
        program_day: fromOne(plan.day_index),
        keys: parseAssignmentRows(snapshot ? snapshot.exercises_json : plan.exercises).map((r) =>
          keyOf(r.exercise_external_id),
        ),
      }))
      .sort((a, b) => a.day.localeCompare(b.day));
    return { ahead: ahead.slice(0, AHEAD_MAX), ahead_complete: ahead.length <= AHEAD_MAX };
  }
}

/** week_index and day_index count from 0, a coach from 1. */
const fromOne = (index: number | null) => (index === null ? null : index + 1);

/** What is stored of a day. Not `whole`: a part of it cannot be read, so the day is shown but never written over. */
function storedDay({
  id,
  snapshot,
  workout_plan: plan,
  client_note,
  adjustment_proposals,
}: WeekDay) {
  const stored = snapshot ? snapshot.exercises_json : plan.exercises;
  const rows = parseAssignmentRows(stored);
  const column = snapshot?.coach_edits_json ?? null;
  const edits = readEdits(column, id);
  const whole = isWhole(stored, rows) && (edits !== null || column === null);
  return { rows, note: client_note, edits, roman: romanAdjustedSets(adjustment_proposals), whole };
}

function presentDay(a: WeekDay & { day: string }, today: string) {
  const { snapshot, workout_plan: plan } = a;
  const { rows, edits, roman, whole } = storedDay(a);
  const changes = changesOf(rows, edits, roman);
  const unfinished = a.day < today ? 'missed' : 'open';
  const state = a.completed_at ? 'done' : a.skipped_at ? 'left_out' : unfinished;
  return {
    id: a.id,
    day: a.day,
    name: snapshot?.plan_name ?? plan.name,
    type: snapshot?.plan_type ?? plan.type,
    program: plan.program && { ...plan.program, week: fromOne(plan.week_index) },
    program_day: fromOne(plan.day_index),
    state,
    can_change: state === unfinished && whole,
    version: versionText(rows, a.client_note),
    note: a.client_note,
    kept_earlier: edits?.kept_earlier ?? false,
    exercises: rows.map(({ alternative_external_ids: _swaps, ...row }, i) => ({
      ...row,
      key: keyOf(row.exercise_external_id),
      alternatives: alternativesOf(rows[i])?.length ?? 0,
      ...changes.rows[i],
    })),
    removed: changes.removed,
  };
}
