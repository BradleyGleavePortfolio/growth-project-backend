/**
 * CALL-PAGE (20270502016200): the page before the weekly call and the coach's private notes, on the replayed chain.
 * The real services run on the superuser connection, as the API does; the same notes are also read as the signed-in
 * API role `authenticated` (no row-security bypass), a 1 before each 0.
 * Fictional people, fresh ids per run: client A starts with coach F, who holds the notes, and moves to K; S is K's
 * sub-coach with A given, T one without; client B of K. A's phone set New York; the clock is Friday 2026-10-16 13:00 UTC,
 * so the seven days are October 9 to 15.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../src/account-deletion/account-deletion.manifest';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import { ClientNoteDto } from '../../src/coach/call-page.dto';
import { CallPageService } from '../../src/coach/call-page.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('call-page-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const stub = <T>(part: unknown): T => part as T;

describe('CALL-PAGE: the body of a note', () => {
  const wrong = async (plain: object) =>
    (await validate(plainToInstance(ClientNoteDto, plain))).map((e) => e.property);
  it('is 1 to 2,000 letters after trimming', async () => {
    expect(await wrong({ body: '  ' })).toEqual(['body']);
    expect(await wrong({ body: 'x'.repeat(2001) })).toEqual(['body']);
    expect(await wrong({ body: 'x'.repeat(2000), agreed: true })).toEqual([]);
    expect(await wrong({ body: 'x', written_at: 'yesterday' })).toEqual(['written_at']);
  });
});

(DB_URL ? describe : describe.skip)('CALL-PAGE: one page before the call', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: jest.fn(async (_entry: AuditWriteInput) => undefined) };
  const coaches = new CoachService(
    prisma,
    stub<AuditService>(audit),
    new ConsentService(prisma, stub<AuditService>(audit)),
    new SubCoachScopeService(prisma),
  );
  const pages = new CallPageService(prisma, stub<AuditService>(audit), coaches);
  const NOW = new Date('2026-10-16T13:00:00Z');
  const [F, K, S, T, O, A, B] = Array.from({ length: 7 }, () => randomUUID());
  const SECRET = `Left knee ${randomUUID()}`;

  const page = (who: string, client = A) => pages.getPage({ id: who, role: 'coach' }, client, NOW);
  const notes = async (who: string, client = A) =>
    (await pages.listNotes({ id: who, role: 'coach' }, client)).notes.map((n) => n.body);
  const save = (who: string, id: string, body: string, more: Partial<ClientNoteDto> = {}) =>
    pages.saveNote({ id: who, role: 'coach' }, A, id, { body, ...more }, NOW);
  const erase = (who: string, id: string) => pages.deleteNote({ id: who, role: 'coach' }, A, id);
  const notFound = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundException);
  /** As the signed-in API role. */
  const as = <R>(who: string, query: (tx: Prisma.TransactionClient) => Promise<R>) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        JSON.stringify({ sub: who }),
      );
      return query(tx);
    });
  const seen = (who: string) =>
    as(who, (tx) => tx.coachClientNote.count({ where: { client_id: A, coach_id: F } }));

  beforeAll(async () => {
    for (const [id, role, coach_id] of [
      [F, 'coach', null],
      [K, 'coach', null],
      [S, 'coach', K],
      [T, 'coach', K],
      [O, 'owner', null],
      [A, 'student', F],
      [B, 'student', K],
    ] as const) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `call-${id}`, name: 'Live person', role, coach_id },
      });
    }
    for (const sub_coach_id of [S, T]) {
      await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id } });
    }
    await prisma.subCoachAssignment.create({
      data: { head_coach_id: K, sub_coach_id: S, client_id: A },
    });
    await prisma.notificationPreferences.create({
      data: { user_id: A, timezone: 'America/New_York', timezone_updated_at: NOW },
    });
  });
  afterAll(() => prisma.$disconnect());

  describe("the coach's private notes", () => {
    const [first, second, agreed] = Array.from({ length: 3 }, () => randomUUID());

    it('one sent twice is one note; they stand newest first by the day they were written', async () => {
      await save(F, first, SECRET, { written_at: '2026-10-12T09:00:00Z' });
      await save(F, first, SECRET, { written_at: '2026-10-12T09:00:00Z' });
      await Promise.all([save(F, second, 'Hotel gym only.'), save(F, second, 'Hotel gym only.')]);
      await save(F, agreed, 'Protein at breakfast.', {
        agreed: true,
        written_at: '2026-10-09T17:00:00Z',
      });
      expect(await notes(F)).toEqual(['Hotel gym only.', SECRET, 'Protein at breakfast.']);
      const on = (await page(F)).notes;
      expect([on.latest.map((n) => n.id), on.agreed?.id, on.total]).toEqual([
        [second, first],
        agreed,
        3,
      ]);
      const older = (after: string) => pages.listNotes({ id: F, role: 'coach' }, A, after);
      expect((await older(second)).notes.map((n) => n.id)).toEqual([first, agreed]);
      // The note a page ended with was deleted meanwhile: no older ones, never the newest again.
      expect(await older(randomUUID())).toEqual({ notes: [], more: false });
      // A phone whose clock runs ahead does not pin its note to the top.
      const ahead = randomUUID();
      expect(
        (await save(F, ahead, 'Ahead', { written_at: '2030-01-01T00:00:00Z' })).written_at,
      ).toEqual(NOW);
      await erase(F, ahead);
    });

    it('a change keeps the day it was written; a note deleted twice is gone', async () => {
      const changed = await save(F, second, 'Hotel gym, no rack.');
      expect(changed).toMatchObject({ id: second, body: 'Hotel gym, no rack.', agreed: false });
      expect(await save(F, agreed, 'Protein at breakfast, daily.')).toMatchObject({ agreed: true });
      await erase(F, second);
      expect(await erase(F, second)).toEqual({ id: second, deleted: true });
      expect(await notes(F)).toEqual([SECRET, 'Protein at breakfast, daily.']);
    });

    it('another coach, a sub-coach, the platform owner and the client get 404 on all four, and change nothing', async () => {
      for (const who of [K, S, T, O, A, B]) {
        await notFound(page(who));
        await notFound(notes(who));
        await notFound(save(who, first, 'Changed'));
        await notFound(erase(who, first));
      }
      await notFound(pages.getPage({ id: O, role: 'owner' }, A, NOW));
      // K names a client of their own and F's note: nothing is told of it.
      await notFound(pages.saveNote({ id: K, role: 'coach' }, B, first, { body: 'Mine' }, NOW));
      await pages.deleteNote({ id: K, role: 'coach' }, B, first);
      expect(await notes(F)).toEqual([SECRET, 'Protein at breakfast, daily.']);
    });

    it('row rules: only the writer reads; no API role writes, the writer included', async () => {
      expect(
        await prisma.$queryRaw`SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class
          WHERE oid = '"CoachClientNote"'::regclass`,
      ).toEqual([{ forced: true }]);
      expect(await seen(F)).toBe(2);
      for (const who of [A, K, S, T, B]) expect(await seen(who)).toBe(0);
      for (const who of [F, A, K]) {
        for (const sql of [
          `UPDATE "CoachClientNote" SET "body" = 'Changed' WHERE "client_id" = '${A}'`,
          `DELETE FROM "CoachClientNote" WHERE "client_id" = '${A}'`,
        ])
          await expect(as(who, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(/42501/);
      }
    });

    it("F's own download holds the notes F wrote; A's, K's, S's and the log of who looked hold no word of them", async () => {
      const exporter = new DataExportService(prisma);
      const build = Reflect.get(exporter, '_buildArchive') as (
        who: string,
        id: string,
      ) => Promise<{ buffer: Buffer }>;
      const archive = async (who: string) =>
        (await build.call(exporter, who, randomUUID())).buffer.toString('utf8');
      const own = JSON.parse(await archive(F)).coach_client_notes as Array<Record<string, unknown>>;
      expect(own.map((n) => [n.client_id, n.body])).toEqual([
        [A, 'Protein at breakfast, daily.'],
        [A, SECRET],
      ]);
      for (const who of [A, K, S]) expect(await archive(who)).not.toContain(SECRET);
      expect(JSON.stringify(audit.write.mock.calls)).not.toContain(SECRET);
    });

    it('A moves to K: F loses the page and the notes at once, K and S read none and write their own', async () => {
      await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
      await notFound(page(F));
      await notFound(notes(F));
      await notFound(save(F, first, 'Changed'));
      expect(await seen(F)).toBe(0);
      expect((await page(K)).notes).toEqual({ latest: [], agreed: null, total: 0 });
      await save(K, randomUUID(), 'From K');
      await save(S, randomUUID(), 'From S');
      expect([await notes(K), await notes(S)]).toEqual([['From K'], ['From S']]);
      for (const who of [T, A]) await notFound(notes(who));
    });

    it('they go with the coach who wrote them, and with the client they are about', async () => {
      const steps = ERASURE_MANIFEST.filter((e) => e.model === 'CoachClientNote');
      const gone = (userId: string) =>
        prisma.$transaction((tx) =>
          executeErasureManifest(
            tx,
            { userId, email: `call-${userId}`, tombstoneEmail: `${randomUUID()}@x.test`, now: NOW },
            steps,
          ),
        );
      const left = () => prisma.coachClientNote.count({ where: { client_id: A } });
      await gone(F);
      expect(await left()).toBe(2);
      await gone(A);
      expect(await left()).toBe(0);
    });
  });

  describe('the numbers, of October 9 to 15 in the client’s own days', () => {
    const three = [
      { exercise_external_id: 'ex-a', order: 0, sets: 3, reps_or_duration_seconds: 8 },
      { exercise_external_id: 'ex-b', order: 1, sets: 3, reps_or_duration_seconds: 8 },
      { exercise_external_id: 'ex-c', order: 2, sets: 2, reps_or_duration_seconds: 8 },
    ];

    it('with nothing logged and nothing planned it says none, never 0', async () => {
      expect(await page(K)).toMatchObject({
        today: '2026-10-16',
        period: { from: '2026-10-09', to: '2026-10-15' },
        next_session: null,
        targets: null,
        food: { logged_days: 0, average: null },
        movements: { planned: 0, done: 0, partly: 0, days_not_known: 0 },
        weight: null,
        check_in: null,
      });
    });

    it('food is the average of the logged days; today and the day before the seven do not count', async () => {
      const { id: food_item_id } = await prisma.foodItem.create({
        data: {
          name: 'Live food',
          calories: 200,
          protein_g: 20,
          carbs_g: 10,
          fat_g: 5,
          serving_description: '1 serving',
          serving_size_grams: 100,
        },
      });
      for (const [date, quantity_multiplier] of [
        ['2026-10-08', 50],
        ['2026-10-09', 2],
        ['2026-10-09', 3],
        ['2026-10-15', 10],
        ['2026-10-16', 50],
      ] as const) {
        await prisma.loggedFoodEntry.create({
          data: {
            user_id: A,
            food_item_id,
            date: new Date(date),
            quantity_multiplier,
            meal_type: 'lunch',
          },
        });
      }
      await prisma.macroTarget.create({
        data: {
          ...{ client_id: A, coach_id: K, calories_kcal: 2000, protein_g: 170, carbs_g: 200 },
          ...{ fats_g: 65, effective_from: new Date('2026-10-01') },
        },
      });
      const { targets, food } = await page(K);
      expect(targets).toEqual({ calories: 2000, protein_g: 170, carbs_g: 200, fat_g: 65 });
      expect(food).toEqual({
        logged_days: 2,
        average: { calories: 1500, protein_g: 150, carbs_g: 75, fat_g: 38 },
      });
    });

    it('movements are the exercises planned and done; a finished day without its sets is not guessed', async () => {
      const plan = await prisma.workoutPlan.create({
        data: { coach_id: K, name: 'Live plan', type: 'strength' },
      });
      const planned = async (at: string, done?: string) =>
        (
          await prisma.clientWorkoutAssignment.create({
            data: {
              ...{ workout_plan_id: plan.id, client_id: A, assigned_by_coach_id: K },
              ...{ scheduled_for: new Date(at), completed_at: done ? new Date(done) : null },
              snapshot: {
                create: {
                  ...{ plan_name: 'Live plan', plan_type: 'strength', exercises_json: three },
                  ...{ source_plan_id: plan.id, source_version: 1 },
                },
              },
            },
          })
        ).id;
      const log = (id: string, sets: number[]) =>
        prisma.workoutSession.create({
          data: {
            ...{
              user_id: A,
              date: new Date('2026-10-14'),
              workout_name: 'Live',
              workout_type: 'strength',
            },
            exercises: {
              create: sets.map((sets_completed, plan_order) => ({
                ...{
                  exercise_name: three[plan_order].exercise_external_id,
                  muscle_group: 'chest' as const,
                },
                ...{ sets_completed, reps_per_set: [], weight_per_set: [] },
                ...{ plan_assignment_id: id, plan_order },
              })),
            },
          },
        });
      await log(await planned('2026-10-12T12:00:00Z', '2026-10-12T20:00:00Z'), [3, 1, 2]);
      await planned('2026-10-13T12:00:00Z'); // never opened
      await planned('2026-10-14T12:00:00Z', '2026-10-14T20:00:00Z'); // finished, and no set names it
      await planned('2026-10-09T03:59:00Z'); // still October 8 in New York
      await planned('2026-10-16'); // today
      expect((await page(K)).movements).toEqual({
        planned: 6,
        done: 2,
        partly: 1,
        days_not_known: 1,
      });
    });

    it('weight is the newest weigh-in against one a week older or more, and both carry their day', async () => {
      const weigh = (date: string, weight_lbs: number) =>
        prisma.weightLog.create({ data: { user_id: A, date: new Date(date), weight_lbs } });
      await weigh('2026-10-15', 182.4);
      expect((await page(K)).weight).toEqual({
        latest: { date: '2026-10-15', weight_lbs: 182.4 },
        before: null,
      });
      await weigh('2026-10-12', 183);
      expect((await page(K)).weight?.before).toEqual({ date: '2026-10-12', weight_lbs: 183 });
      await weigh('2026-10-07', 183.6);
      await weigh('2026-09-01', 190);
      expect((await page(K)).weight?.before).toEqual({ date: '2026-10-07', weight_lbs: 183.6 });
    });

    it("the last check-in, and the caller's own next session, one under way included", async () => {
      await prisma.checkIn.create({
        data: {
          user_id: A,
          date: new Date('2026-10-15'),
          mood: 4,
          energy: 3,
          soreness: 0,
          notes: 'Long week',
        },
      });
      const session = (coach_id: string, start: string, end: string) =>
        prisma.coachingSession.create({
          data: {
            ...{ coach_id, client_id: A, status: 'scheduled' as const, title: 'Weekly call' },
            ...{ start_at: new Date(start), end_at: new Date(end) },
          },
        });
      await session(S, '2026-10-16T12:30:00Z', '2026-10-16T13:30:00Z');
      await session(K, '2026-10-17T12:30:00Z', '2026-10-17T13:30:00Z');
      const now = await session(K, '2026-10-16T12:45:00Z', '2026-10-16T13:15:00Z');
      const out = await page(K);
      expect(out.check_in).toMatchObject({
        date: '2026-10-15',
        mood: 4,
        energy: 3,
        notes: 'Long week',
      });
      expect(out.next_session?.id).toBe(now.id);
    });
  });
});
