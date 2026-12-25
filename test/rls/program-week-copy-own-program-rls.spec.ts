/**
 * COPY-WEEK-BE, LS round 1: undoWeekCopy takes the ids of the workouts it archives and brings back from the newest row
 * of the program's history. The row rules let whoever owns a program write such a row (p_workoutprogramrevision_insert,
 * 20261215000000), so those ids are the caller's word. They may name only workouts of that very program.
 * Fictional people: Kim (head coach), a coach on Kim's team, a coach of another business.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'program-week-copy-own-program-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

(DB_URL ? describe : describe.skip)(
  'COPY-WEEK: an undo reaches the workouts of its own program alone',
  () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const scope = new SubCoachScopeService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope);
    const library = new ProgramLibraryService(
      prisma,
      builder,
      new ProgramDeliveryService(prisma),
      scope,
    );
    const [KIM, TEAM, OTHER] = [randomUUID(), randomUUID(), randomUUID()];

    const program = (who: string, weeks = 2) =>
      library.createProgram(who, { name: 'Strength base', weeks, days_per_week: 2 }, randomUUID());
    const fill = (who: string, id: string, week: number, day: number) =>
      library.setDay(who, id, week, day, { source: 'blank' }, randomUUID());
    const live = async (program_id: string) =>
      (
        await prisma.workoutPlan.findMany({
          where: { program_id, archived_at: null },
          orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
          select: { id: true, week_index: true },
        })
      ).map((d) => ({ plan_id: d.id, week: d.week_index }));
    /** `who` writes a line into the history of an own program as the API role, past the server. */
    const line = (who: string, program_id: string, structure: object) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', 'coach', true)`);
        const claims = JSON.stringify({ sub: who, role: 'authenticated' });
        await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, claims);
        return tx.$executeRawUnsafe(
          `INSERT INTO public."WorkoutProgramRevision" ("id","program_id","revision_index","structure_json","author_id","author_kind","cause")
         VALUES ($1, $2, 99, $3::jsonb, $4, 'coach', 'manual_edit')`,
          ...[randomUUID(), program_id, JSON.stringify(structure), who],
        );
      });
    const undo = (who: string, id: string, version: number) =>
      library.undoWeekCopy(who, id, version).then(
        () => 'done',
        () => 'refused',
      );

    beforeAll(async () => {
      process.env.FEATURE_MWB_TEMPLATES = 'true';
      for (const [id, coach_id] of [
        [KIM, null],
        [TEAM, KIM],
        [OTHER, null],
      ] as const) {
        const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
        await prisma.user.create({ data: { ...own, role: 'coach', coach_id } });
      }
      await prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: KIM, sub_coach_id: TEAM },
      });
    });
    afterAll(() => prisma.$disconnect());

    it("a team member who may only read cannot take the copied week out of the head coach's program", async () => {
      const { id: shared } = await program(KIM);
      await prisma.workoutProgram.update({
        where: { id: shared },
        data: { visibility: 'tenant_shared' },
      });
      for (const day of [0, 2]) await fill(KIM, shared, 0, day);
      await library.copyWeek(KIM, shared, 0, { into: [1], if_filled: 'keep' }, randomUUID());
      const before = await live(shared);
      expect(before).toHaveLength(4);
      const own = await program(TEAM);
      const made = before.filter((d) => d.week === 1).map((d) => d.plan_id);
      expect(await line(TEAM, own.id, { days: [], copy: { made, replaced: [] } })).toBe(1);
      await undo(TEAM, own.id, own.version);
      expect(await live(shared)).toEqual(before);
    });

    it('a coach of another business cannot bring back a workout that Kim took out', async () => {
      const { id } = await program(KIM);
      for (const day of [0, 2]) await fill(KIM, id, 0, day);
      const [out] = await live(id);
      await library.clearDay(KIM, id, 0, 0);
      const before = await live(id);
      expect(before).toHaveLength(1);
      const { id: own } = await program(OTHER);
      await fill(OTHER, own, 0, 0);
      const { copy } = await library.copyWeek(
        OTHER,
        own,
        0,
        { into: [1], if_filled: 'keep' },
        randomUUID(),
      );
      const days = await live(own);
      const made = [days[1].plan_id];
      expect(await line(OTHER, own, { days, copy: { made, replaced: [out.plan_id] } })).toBe(1);
      await undo(OTHER, own, copy.version);
      expect(await live(id)).toEqual(before);
    });
  },
);
