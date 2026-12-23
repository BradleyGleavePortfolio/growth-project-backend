import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { zonedWallTimeToUtc } from '../broadcasts/tz';
import { clientWeek } from '../coach/client-week';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { plannedDay } from '../workout/planned-day';
import { changesOf, isWhole, keyOf, readEdits, versionText } from './plan-day-edits';
import { alternativesOf } from './plan-exercise-fields';
import {
  parseAssignmentRows,
  ROMAN_APPLIED_PROPOSALS,
  romanAdjustedSets,
  WorkoutBuilderService,
} from './workout-builder.service';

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

/** PLAN-DAYS: one client's planned days, for the coach who has the client now. Writes nothing but the audit row. */
@Injectable()
export class PlanDaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workoutBuilder: WorkoutBuilderService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The Monday-to-Sunday week that holds `day` (none: today), in the zone getClientWeek finds, each day by the rule of
   * plannedDay: a plain Monday can stand before the client's own midnight, so the read starts a day early. An unknown
   * client (404) and one the caller does not coach now (403) are refused before anything else is read.
   */
  async readWeek(
    caller: { id: string; role: string },
    clientId: string,
    day: string | undefined,
    from: { ip: string | null; userAgent: string | null },
  ) {
    await this.workoutBuilder.assertCanAccessClient(caller.id, clientId);
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      ...{ actorId: caller.id, actorRole: caller.role, tenantCoachId: caller.id },
      ...{ targetUserId: clientId, targetType: 'user', targetId: clientId },
      ...from,
      metadata: { view: 'plan_days' },
    });

    const zone =
      (await resolveRecipientTimeZone(this.prisma, clientId)) ??
      (await resolveRecipientTimeZone(this.prisma, caller.id)) ??
      'America/Los_Angeles';
    const { today, todayFrom, dayOf } = clientWeek(new Date(), zone);
    const [y, m, d] = (day ?? today).split('-').map(Number);
    const week = clientWeek(zonedWallTimeToUtc(y, m, d, 12, 0, zone), zone);
    const nextMonday = dayOf(week.to);
    const around = { gte: new Date(week.from.getTime() - DAY_MS), lt: week.to };
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: { client_id: clientId, scheduled_for: around },
      select: WEEK_DAY,
      orderBy: IN_ORDER,
    });
    return {
      week_start: week.start,
      today,
      // What this server can do with a day; the later parts add to it.
      can: [],
      days: rows
        .map((a) => ({ ...a, day: plannedDay(a.scheduled_for, dayOf) }))
        .filter((a) => a.day >= week.start && a.day < nextMonday)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map((a) => presentDay(a, today)),
      ...(await this.daysAhead(clientId, today, todayFrom, dayOf)),
    };
  }

  /** The open days from today on: any moment from the client's own midnight, and today as a plain date (00:00 UTC). */
  private async daysAhead(
    clientId: string,
    today: string,
    todayFrom: Date,
    dayOf: (at: Date) => string,
  ) {
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: {
        ...{ client_id: clientId, completed_at: null, skipped_at: null },
        OR: [{ scheduled_for: { gte: todayFrom } }, { scheduled_for: new Date(today) }],
      },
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

function presentDay(a: WeekDay & { day: string }, today: string) {
  const { snapshot, workout_plan: plan } = a;
  const stored = snapshot ? snapshot.exercises_json : plan.exercises;
  const rows = parseAssignmentRows(stored);
  const edits = readEdits(snapshot?.coach_edits_json, a.id);
  const changes = changesOf(rows, edits, romanAdjustedSets(a.adjustment_proposals));
  const unfinished = a.day < today ? 'missed' : 'open';
  const state = a.completed_at ? 'done' : a.skipped_at ? 'left_out' : unfinished;
  return {
    id: a.id,
    day: a.day,
    name: snapshot?.plan_name ?? plan.name,
    type: snapshot?.plan_type ?? plan.type,
    program: plan.program && { ...plan.program, week: (plan.week_index ?? 0) + 1 },
    program_day: fromOne(plan.day_index),
    state,
    can_change: state === unfinished && isWhole(stored, rows),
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
