import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { outcomes, severalClientsApp } from '../utils/several-clients-app';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no database');
jest.setTimeout(120_000);

describe('LO attack round 2', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);
  const quiet = { capture: () => undefined, createNotification: async () => ({}) };
  const autosave = new WorkoutBuilderAutosaveService(prisma, builder, stub(quiet), scope);
  const outbox = new PushDeliveryService(prisma, stub<ExpoPushClient>({ send: async (all: unknown[]) => all.map((_m, i) => ({ status: 'ok', id: `t${i}` })) }));
  outbox.autoDrain = false;
  const bell = new NotificationsService(prisma, undefined, undefined, outbox);
  const told = async (ids: string[]) => {
    const rows = await prisma.notification.findMany({ where: { user_id: { in: ids }, kind: 'workout_updated' } });
    for (const r of rows) expect(JSON.stringify(r)).not.toMatch(/Move fast|For later/);
    return rows.map((r) => r.user_id);
  };
  const days = Reflect.construct(PlanDaysService, [prisma, builder, new AuditService(prisma), bell]) as PlanDaysService;
  const app = severalClientsApp(stub({}), builder);
  const [K, S, Z] = Array.from({ length: 3 }, () => randomUUID());
  const DAY = '2026-12-29';

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [K, S, Z].includes(id) ? ('coach' as const) : ('student' as const);
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    return id;
  };
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => person(K)));
  const head = async (id: string) => {
    const p = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const at = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: p.head_revision_id ?? '' } });
    return { version: p.version, index: at.revision_index, token: computeLockToken(id, p.version, at.id) };
  };
  const save = async (id: string, ...ops: object[]) => {
    const { index, token } = await head(id);
    return autosave.applyAutosave(id, { userId: K }, { base_revision_index: index, lock_token: token, cause: 'autosave', ops });
  };
  const write = (id: string, day_note: string | null) => save(id, { op: 'plan_meta', meta: { day_note } });
  const add = (order: number, x: string) => ({ op: 'upsert_exercise', payload: { exercise_external_id: x, order, sets: 3, reps_or_duration_seconds: 5 } });
  const workout = async (note?: string) => {
    const { id } = await builder.createPlan(K, { name: 'Lower A', type: WorkoutType.strength, duration_estimate_minutes: 45 });
    await save(id, add(1, 'seed:legs-001'), add(2, 'plank'));
    if (note) await write(id, note);
    return id;
  };
  const several = async (id: string, client_ids: string[], day = DAY) =>
    (await (await app).post(K, `/workout-plans/${id}/assignments/several`, { client_ids, scheduled_for: `${day}T00:00:00Z` })).data;
  /** What the client's own two reads say, and they have to agree. */
  const reads = async (client: string) => {
    const { items } = (await builder.listMyAssignments(client, { limit: 50 })) as { items: any[] };
    const singles = await Promise.all(items.map((i) => builder.getMyAssignment(client, i.id)));
    const notes = items.map((i) => i.client_note);
    expect(singles.map((s: any) => s.client_note)).toEqual(notes);
    expect(JSON.stringify([items, singles])).not.toContain('day_note');
    return notes;
  };

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'lo-attack-test-secret-0123456789';
    await person(null, K);
    await person(null, Z);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  });
  afterAll(async () => {
    await (await app).close();
    await prisma.$disconnect();
  });

  it('A: one press to a mixed list: who gets a day reads the note of now, nobody else changes', async () => {
    const id = await workout('Old.');
    const [fresh, open, done, seated] = await people(4);
    const foreign = await person(Z);
    const nobody = randomUUID();
    await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id: seated } });
    expect(outcomes(await several(id, [open, done]))).toEqual(['assigned', 'assigned']);
    await prisma.clientWorkoutAssignment.updateMany({ where: { client_id: done }, data: { completed_at: new Date() } });
    await write(id, 'New.');
    const out = await several(id, [fresh, open, done, foreign, nobody, seated, fresh]);
    expect(outcomes(out)).toEqual(['assigned', 'already_assigned', 'assigned', 'failed:not_your_client', 'failed:client_not_found', 'assigned']);
    expect(await reads(fresh)).toEqual(['New.']);
    expect(await reads(open)).toEqual(['Old.']);
    expect((await reads(done)).sort()).toEqual(['New.', 'Old.']);
    expect(await reads(foreign)).toEqual([]);
    expect(await reads(seated)).toEqual(['New.']);
  });

  it('B: a package gives a workout and a program called (copy): the notes are there, the same purchase twice is one day', async () => {
    const [buyer, id] = [await person(K), await workout('From the package.')];
    const resolver = new WorkoutAssetResolver(builder, new ResolverSubCoachScope(scope), delivery);
    const buy = (assetId: string, clientPurchaseId: string, contentId: string) =>
      resolver.materialise({ clientId: buyer, coachId: K, assetId, clientPurchaseId, contentId });
    const first = await buy(id, 'p1', 'c1');
    await write(id, 'Later.');
    expect(await buy(id, 'p1', 'c1')).toEqual(first);
    expect(await reads(buyer)).toEqual(['From the package.']);
    const { id: master } = await library.createProgram(K, { name: 'Base (copy)', weeks: 1, days_per_week: 2 }, randomUUID());
    for (const day of [0, 2]) await library.setDay(K, master, 0, day, { source: 'blank' }, randomUUID());
    const second = await prisma.workoutPlan.findFirstOrThrow({ where: { program_id: master, day_index: 2 } });
    await write(second.id, 'Second day.');
    await buy(master, 'p2', 'c2');
    expect((await reads(buyer)).sort()).toEqual(['From the package.', 'Second day.', null].sort());
    const copy = await prisma.workoutProgram.findFirstOrThrow({ where: { client_id: buyer } });
    expect(copy.name).toBe('Base');
  });

  it('C: after a press to three, one day is changed four times; the others and the workout keep their text', async () => {
    const [id, three] = [await workout('Move fast.'), await people(3)];
    const today = new Date().toISOString().slice(0, 10);
    await several(id, three, today);
    const [x, y, z] = three;
    const who = { id: K, role: 'coach' };
    const none = { ip: null, userAgent: null };
    const read = async (c: string) => (await days.readWeek(who, c, today, none)).days[0] as any;
    const change = async (body: object) => {
      const day = await read(x);
      const out = await days.saveDay(who, x, day.id, { version: day.version, ...body } as any, randomUUID(), none);
      await new Promise((next) => setTimeout(next, 250));
      return out.changed.length;
    };
    for (const c of three) expect((await read(c)).note).toBe('Move fast.');
    expect(await change({ note: 'Move fast.' })).toBe(0);
    expect(await told(three)).toEqual([]);
    const [a, b] = (await read(x)).exercises;
    expect(await change({ exercises: [{ from: a.order, sets: 4 }, { from: b.order }] })).toBe(1);
    expect([await reads(x), await told(three)]).toEqual([['Move fast.'], [x]]);
    expect(await change({ note: null })).toBe(1);
    expect(await reads(x)).toEqual([null]);
    expect(outcomes(await several(id, three, today))).toEqual(Array(3).fill('already_assigned'));
    expect(await reads(x)).toEqual([null]);
    await write(id, 'For later ones.');
    expect([await reads(x), await reads(y), await reads(z)]).toEqual([[null], ['Move fast.'], ['Move fast.']]);
    expect(await told(three)).toEqual([x]);
    const [late] = await people(1);
    await several(id, [x, late], '2026-12-30');
    expect([await reads(x), await reads(late)]).toEqual([[null, 'For later ones.'], ['For later ones.']]);
  });

  it('D: 50 clients in one press read the longest note letter for letter', async () => {
    const note = `Line one.\n${'\u{1F4AA}'.repeat(20)} "quotes" <b>${'a'.repeat(280)}`.slice(0, 280);
    const [id, fifty] = [await workout(note), await people(50)];
    const from = Date.now();
    expect((await several(id, fifty)).summary).toEqual({ total: 50, assigned: 50, already_assigned: 0, failed: 0 });
    console.warn(`LO D: 50 clients in ${Date.now() - from} ms`);
    for (const c of fifty) expect(await reads(c)).toEqual([note]);
  });

  it('E: the note changes while a press runs: every day has the note of the version it was made from', async () => {
    const [id, many] = [await workout('n0'), await people(40)];
    const at = new Map([[(await head(id)).version, 'n0']]);
    const run = several(id, many);
    let over = false;
    void run.then(() => (over = true));
    for (let i = 1; !over && i < 200; i += 1) {
      await write(id, `n${i}`);
      at.set((await head(id)).version, `n${i}`);
    }
    expect((await run).summary.assigned).toBe(40);
    const rows = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id }, include: { snapshot: true } });
    const wrong = rows.filter((r) => at.get(r.snapshot?.source_version ?? -1) !== r.client_note);
    console.warn(`LO E: ${new Set(rows.map((r) => r.client_note)).size} different notes on 40 days`);
    expect(wrong).toEqual([]);
    expect(new Set(rows.map((r) => r.client_note)).size).toBeGreaterThan(1);
  });

  it('F: undo and redo between presses: each client reads the text of the moment', async () => {
    const [id, [p, q, r]] = [await workout(), await people(3)];
    const before = (await head(id)).index;
    await write(id, 'Here.');
    const after = (await head(id)).index;
    await autosave.applyUndo(id, { userId: K }, { to_revision_index: before });
    await several(id, [p]);
    await autosave.applyUndo(id, { userId: K }, { to_revision_index: after });
    await several(id, [q]);
    await builder.setExercises(K, id, [{ exercise_external_id: 'plank', order: 1, sets: 2, reps_or_duration_seconds: 30 }]);
    await several(id, [r]);
    expect([await reads(p), await reads(q), await reads(r)]).toEqual([[null], ['Here.'], ['Here.']]);
  });

  it('G: a sub-coach gives a workout of their own to one client and to two in one press', async () => {
    const [p, q, r] = await people(3);
    for (const client_id of [p, q, r]) {
      await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id } });
    }
    const { id } = await builder.createPlan(S, { name: 'Sam A', type: WorkoutType.strength, duration_estimate_minutes: 30 });
    const { index, token } = await head(id);
    const ops = [{ op: 'plan_meta', meta: { day_note: 'From Sam.' } }];
    await autosave.applyAutosave(id, { userId: S }, { base_revision_index: index, lock_token: token, cause: 'autosave', ops });
    const when = { scheduled_for: `${DAY}T00:00:00Z` };
    const one = await (await app).post<any>(S, `/workout-plans/${id}/assignments`, { client_id: p, ...when });
    const two = await (await app).post(S, `/workout-plans/${id}/assignments/several`, { client_ids: [q, r], ...when });
    expect([one.status, outcomes(two.data)]).toEqual([201, ['assigned', 'assigned']]);
    expect([await reads(p), await reads(q), await reads(r)]).toEqual([['From Sam.'], ['From Sam.'], ['From Sam.']]);
  });

  it('H: a day finished after the coach changed it keeps its own text, and the next one has the text of the workout', async () => {
    const [id, [p]] = [await workout('First.'), await people(1)];
    await several(id, [p]);
    const [{ id: day }] = await prisma.clientWorkoutAssignment.findMany({ where: { client_id: p } });
    await builder.updateAssignment(K, day, { client_note: 'Only for you.' } as any);
    await builder.completeAssignment(p, day, { idempotency_key: randomUUID() } as any);
    await several(id, [p]);
    expect((await reads(p)).sort()).toEqual(['First.', 'Only for you.']);
  });
});
