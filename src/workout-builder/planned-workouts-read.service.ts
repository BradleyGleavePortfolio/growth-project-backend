/**
 * COACH-REMOVES-ANY: what is planned for one client and who made it, for whoever may act for the client today. It
 * counts by the removal's own two rules (OPEN, OWN_COPY): `left` is what a removal takes off, the rest what it keeps.
 * Of another coach's work nothing leaves the server but the name on this client's plan. The number of questions to
 * the database is the same for any plan.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { clientWeek } from '../coach/client-week';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { plannedDay } from '../workout/planned-day';
import { OPEN, OWN_COPY } from './planned-workout-removal';
import { SINGLE_WORKOUTS_MAX } from './planned-workouts.dto';
import { ProgramLibraryService } from './program-library.service';
import { onTeamWhere } from './tenant-clients';
import { WorkoutBuilderService } from './workout-builder.service';

const PROGRAM = {
  ...{ id: true, name: true, is_template: true, cloned_from_id: true },
  // What sign-up writes on the first revision of the program it gives (OnboardingService).
  revisions: {
    where: { revision_index: 0, structure_json: { path: ['materialised'], not: Prisma.AnyNull } },
    select: { id: true },
  },
} satisfies Prisma.WorkoutProgramSelect;
const DAY = {
  ...{ id: true, scheduled_for: true, completed_at: true, started_at: true, skipped_at: true },
  ...{ assigned_by_coach_id: true, snapshot: { select: { plan_name: true } } },
  workout_plan: { select: { name: true, program: { select: PROGRAM } } },
} satisfies Prisma.ClientWorkoutAssignmentSelect;
type Day = Prisma.ClientWorkoutAssignmentGetPayload<{ select: typeof DAY }> & { on: string };
type Program = Prisma.WorkoutProgramGetPayload<{ select: typeof PROGRAM }>;

/** The same rule on a row already read as in a question to the database. */
const fits = <T extends object>(row: T, rule: Partial<T>) =>
  Object.entries(rule).every(([key, value]) => row[key as keyof T] === value);

@Injectable()
export class PlannedWorkoutsReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workoutBuilder: WorkoutBuilderService,
    private readonly programs: ProgramLibraryService,
  ) {}

  /** Every date is a day (YYYY-MM-DD) in the client's own time zone, as getClientWeek finds it. */
  async read(userId: string, clientId: string) {
    const actor = await this.programs.resolveActor(userId);
    if (actor.id === '') await this.workoutBuilder.assertCanAccessClient(actor.id, clientId);
    const zone =
      (await resolveRecipientTimeZone(this.prisma, clientId)) ??
      (await resolveRecipientTimeZone(this.prisma, actor.id)) ??
      'America/Los_Angeles';
    const { today, dayOf } = clientWeek(new Date(), zone);
    // The days come in one question, so all numbers are of one moment: the open ones, and every day of a copy with one.
    const withOpenDay = { some: { assignments: { some: { client_id: clientId, ...OPEN } } } };
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: {
        client_id: clientId,
        assigned_by_coach_id: actor.id,
        OR: [OPEN, { workout_plan: { program: { ...OWN_COPY, plans: withOpenDay } } }],
      },
      select: DAY,
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
    });
    const days: Day[] = rows
      .map((d) => ({ ...d, on: plannedDay(d.scheduled_for, dayOf) }))
      .sort((a, b) => a.on.localeCompare(b.on));
    const copies = new Map<string, { program: Program; all: Day[] }>();
    const singles: Day[] = [];
    for (const d of days) {
      const { program } = d.workout_plan;
      if (program && fits(program, OWN_COPY)) {
        const copy = copies.get(program.id) ?? { program, all: [] };
        copies.set(program.id, { program, all: [...copy.all, d] });
      } else singles.push(d);
    }

    const masters = [...copies.values()].flatMap(({ program }) => program.cloned_from_id ?? []);
    const library = await this.prisma.workoutProgram.findMany({
      where: { id: { in: masters }, ...this.programs.readableWhere(actor) },
      select: { id: true },
    });
    const makers = [...new Set(days.map((d) => d.assigned_by_coach_id))];
    const team = await this.prisma.user.findMany({
      where: { id: { in: makers }, ...onTeamWhere(actor.tenantId) },
      select: { id: true },
    });
    const madeBy = ({ assigned_by_coach_id: id }: Day) => {
      if (id === actor.id) return 'you';
      return team.some((coach) => coach.id === id) ? 'team' : 'former_coach';
    };

    const programs = [...copies.values()]
      .map(({ program, all }) => {
        const open = all.filter((d) => fits(d, OPEN));
        const upcoming = open.filter((d) => d.on >= today);
        return { program, all, open, upcoming, next: upcoming[0]?.on ?? 'none' };
      })
      // The next one due first; one with only days gone by last.
      .sort((a, b) => a.next.localeCompare(b.next));
    const dates = programs.map(({ upcoming }) => new Set(upcoming.map((d) => d.on)));
    const together = dates.filter((mine) =>
      dates.some((other) => other !== mine && [...mine].some((on) => other.has(on))),
    );
    return {
      programs: programs.map(({ program, all, open, upcoming }) => ({
        id: program.id,
        name: program.name,
        library_program_id: library.find((p) => p.id === program.cloned_from_id)?.id ?? null,
        from: program.revisions.length > 0 ? 'sign_up' : madeBy(open[0]),
        first_on: all[0].on,
        last_on: all[all.length - 1].on,
        workouts: all.length,
        // Whoever may read this is shown results too (ConsentService); the phone's field may be null.
        done: all.filter((d) => d.completed_at).length as number | null,
        left: open.length,
        missed: open.filter((d) => d.on < today && !d.skipped_at).length,
        upcoming: upcoming.length,
      })),
      single_workouts: singles
        .filter((d) => d.on >= today)
        .concat(singles.filter((d) => d.on < today).reverse())
        .slice(0, SINGLE_WORKOUTS_MAX)
        .map((d) => ({
          id: d.id,
          name: d.snapshot?.plan_name ?? d.workout_plan.name,
          from: madeBy(d),
          planned_on: d.on,
        })),
      single_workouts_total: singles.length,
      programs_on_same_days: together.length,
    };
  }
}
