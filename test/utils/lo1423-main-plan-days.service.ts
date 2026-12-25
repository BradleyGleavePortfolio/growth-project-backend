import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../../src/audit/audit.service';
import { zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { clientWeek } from '../../src/coach/client-week';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { resolveRecipientTimeZone } from '../../src/notifications/recipient-timezone';
import { PrismaService } from '../../src/prisma.service';
import { openFromToday, plannedDay } from '../../src/workout/planned-day';
import {
  aloneIsNormal,
  changesOf,
  dayText,
  isKnownKey,
  isWhole,
  keyOf,
  leavesAll,
  placedRows,
  readEdits,
  versionText,
  withNewNote,
  withNewNumbers,
} from '../../src/workout-builder/plan-day-edits';
import type { SavePlanDayDto } from '../../src/workout-builder/plan-days.dto';
import { alternativesOf } from '../../src/workout-builder/plan-exercise-fields';
import {
  parseAssignmentRows,
  ROMAN_APPLIED_PROPOSALS,
  romanAdjustedSets,
  WorkoutBuilderService,
} from '../../src/workout-builder/workout-builder.service';
import { tellWorkoutChange } from '../../src/workout-builder/workout-change-notice';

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
      can: ['save'],
      days: rows
        .map((a) => ({ ...a, day: plannedDay(a.scheduled_for, dayOf) }))
        .filter((a) => a.day >= week.start && a.day < nextMonday)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map((a) => presentDay(a, today)),
      ...(await this.daysAhead(clientId, today, todayFrom, dayOf)),
    };
  }

  /**
   * One change of one day: its exercises, its note, or both. All or nothing, under the lock of the day's row, which a
   * finish, a move and a change by Roman wait for too: whoever comes second finds what the first one left. The plan
   * behind the day is never written. `key` names the change, so the same tap again is answered and changes nothing.
   * After the commit, and only when THIS call wrote, the client is told (tellWorkoutChange): the answer to a repeated
   * key names the same days, so it cannot say who wrote; `was`, the day before the change, does.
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
    const zone = await this.zoneOf(clientId, caller.id);
    const { today, dayOf } = clientWeek(new Date(), zone);
    const { saved, was } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "ClientWorkoutAssignment"
        WHERE "id" = ${id} AND "client_id" = ${clientId}
        ORDER BY "id" FOR UPDATE`;
      // Below the lock: a client who moved to another coach while this save waited is no longer this coach's.
      await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);
      const a = await tx.clientWorkoutAssignment.findFirst({
        where: { id, client_id: clientId },
        select: WEEK_DAY,
      });
      if (!a) throw new NotFoundException("This workout is no longer on the client's plan.");
      const answer = (day: WeekDay, changed: string[], was?: string) => ({
        saved: {
          change_id: key,
          day: presentDay({ ...day, day: plannedDay(day.scheduled_for, dayOf) }, today),
          changed,
          stayed: [],
        },
        was,
      });

      const { whole, ...day } = storedDay(a);
      if (isKnownKey(day.edits, key)) return answer(a, [id]);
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
      const rows = exercises || !a.snapshot ? JSON.stringify(next.rows) : null;
      if (!a.snapshot) await this.workoutBuilder.writeAssignmentSnapshot(tx, id, a.workout_plan_id);
      // Sent as text: in a JSON value Prisma rounds a weight to 16 digits.
      const [snapshot] = await tx.$queryRaw<NonNullable<WeekDay['snapshot']>[]>`
        UPDATE "ClientWorkoutAssignmentSnapshot"
        SET "exercises_json" = COALESCE(${rows}::jsonb, "exercises_json"),
            "coach_edits_json" = ${JSON.stringify(next.edits)}::jsonb
        WHERE "assignment_id" = ${id}
        RETURNING "plan_name", "plan_type", "exercises_json", "coach_edits_json"`;
      if (noted) {
        await tx.clientWorkoutAssignment.update({ where: { id }, data: { client_note: note } });
      }
      await this.audit.writeTx(tx, {
        action: AuditAction.COACH_PLAN_DAY_CHANGED,
        ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },
        ...{ targetUserId: clientId, targetType: 'workout_assignment', targetId: id },
        ...from,
        metadata: { change_id: key, days: 1, exercises, note: noted },
      });
      return answer({ ...a, client_note: note, snapshot }, [id], dayText(day.rows, day.note));
    });
    if (was) {
      const change = { clientId, zone, was: new Map([[id, was]]) };
      void tellWorkoutChange(this.prisma, this.notifications, change);
    }
    return saved;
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
