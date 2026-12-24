/** LO-1165-2: both forms of the phone's four writes through the server's own controllers, on the replayed chain. Never merge. */
import { randomUUID } from 'crypto';
import { type ExecutionContext, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderController } from '../../src/workout-builder/workout-builder.controller';
import { WorkoutBuilderAutosaveController } from '../../src/workout-builder/workout-builder-autosave.controller';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { MWB_AUTOSAVE_LOCK_TOKEN_SECRET_ENV } from '../../src/workout-builder/lock-token.helper';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const RAW = liveTestDatabaseUrl({ required: true } as never);
const DB_URL = RAW.replace('connection_limit=1', 'connection_limit=12');
process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
process.env[MWB_AUTOSAVE_LOCK_TOKEN_SECRET_ENV] = 'a'.repeat(64);

type Res = { status: number; body: any };
describe('LO-1165-2: the phone and the server', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const K = randomUUID(); const C = randomUUID();
  let app: INestApplication; let base = '';
  beforeAll(async () => {
    for (const [id, role, coach_id] of [[K, 'coach', null], [C, 'student', K]] as const) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `lo1165-${id}`, name: 'Live person', role, coach_id } });
    }
    const m = await Test.createTestingModule({
      controllers: [WorkoutBuilderController, WorkoutBuilderAutosaveController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: SubCoachScopeService, useValue: new SubCoachScopeService(prisma) },
        { provide: AnalyticsService, useValue: new AnalyticsService() },
        { provide: WorkoutBuilderService, useFactory: (s: SubCoachScopeService) => new WorkoutBuilderService(prisma, undefined, s), inject: [SubCoachScopeService] },
        WorkoutBuilderAutosaveService,
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: (c: ExecutionContext) => { c.switchToHttp().getRequest().user = { id: K, role: 'coach' }; return true; } }).compile();
    app = m.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0); base = await app.getUrl(); base = base.replace('[::1]', 'localhost');
  }, 60_000);
  afterAll(async () => { await app?.close(); await prisma.$disconnect(); });
  const call = async (method: string, path: string, body?: unknown, key?: string): Promise<Res> => {
    const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null };
  };
  const rows = (note?: string, sets = 3) => [
    { exercise_external_id: 'bench', order: 1, sets, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, ...(note ? { notes: note } : {}) },
    { exercise_external_id: 'plank', order: 2, sets: 3, reps_or_duration_seconds: 45, unit: 'seconds', rest_seconds: 60 },
  ];
  const make = async () => { const r = await call('POST', '/workout-plans', { name: 'Leg day', type: 'strength' }, randomUUID()); expect(r.status).toBe(201); const id = r.body.id as string; expect((await call('PUT', `/workout-plans/${id}/exercises`, { rows: rows() }, randomUUID())).status).toBe(200); return id; };
  const live = async (id: string) => { const r = await call('GET', `/workout-plans/${id}`); return { name: r.body.name, minutes: r.body.duration_estimate_minutes, rows: r.body.exercises.map((e: any) => `${e.exercise_external_id}|${e.sets}x${e.reps_or_duration_seconds}${e.unit}|${e.rest_seconds}|${e.notes ?? ''}`) }; };

  it('phone main\'s form and the new one, all four writes', async () => {
    const id = await make(); const out: Record<string, [number, number]> = {};
    const bad = async (m: string, p: string, b: unknown) => (await call(m, p, b)).status;
    out.create = [await bad('POST', '/workout-plans', { name: 'Leg day', type: 'strength' }), (await call('POST', '/workout-plans', { name: 'Leg day', type: 'strength' }, randomUUID())).status];
    out.name = [await bad('PATCH', `/workout-plans/${id}`, { name: 'B', type: 'cardio' }), (await call('PATCH', `/workout-plans/${id}`, { name: 'B', type: 'cardio', duration_estimate_minutes: null }, randomUUID())).status];
    out.list = [await bad('PUT', `/workout-plans/${id}/exercises`, rows('slow')), (await call('PUT', `/workout-plans/${id}/exercises`, { rows: rows('slow', 4) }, randomUUID())).status];
    const bareWithKey = (await call('PUT', `/workout-plans/${id}/exercises`, rows('slow'), randomUUID())).status;
    out.assign = [await bad('POST', `/workout-plans/${id}/assignments`, { client_id: C, scheduled_for: '2026-12-23' }), (await call('POST', `/workout-plans/${id}/assignments`, { client_id: C, scheduled_for: '2026-12-23' }, randomUUID())).status];
    console.info(`LO-FORMS ${JSON.stringify(out)} bare list with a key ${bareWithKey}`);
    expect(out).toEqual({ create: [400, 201], name: [400, 200], list: [400, 200], assign: [400, 201] });
    expect(bareWithKey).toBe(400);
    expect(await live(id)).toEqual({ name: 'B', minutes: null, rows: ['bench|4x10reps|60|slow', 'plank|3x45seconds|60|'] });
  });

  it('Assign for today: the same key gives the one assignment back; a changed copy under a new key freezes the newer rows; an old key after a change gives the older', async () => {
    const id = await make(); const k1 = randomUUID(); const k2 = randomUUID(); const body = { client_id: C, scheduled_for: '2026-12-23' };
    const a = await call('POST', `/workout-plans/${id}/assignments`, body, k1);
    const b = await call('POST', `/workout-plans/${id}/assignments`, body, k1);
    expect([a.status, b.status, b.body.id === a.body.id, await prisma.clientWorkoutAssignment.count({ where: { workout_plan_id: id } })]).toEqual([201, 201, true, 1]);
    await call('PUT', `/workout-plans/${id}/exercises`, { rows: rows('new note', 5) }, randomUUID());
    const old = await call('POST', `/workout-plans/${id}/assignments`, body, k1);
    const c = await call('POST', `/workout-plans/${id}/assignments`, body, k2);
    expect([old.body.id === a.body.id, c.body.id === a.body.id, await prisma.clientWorkoutAssignment.count({ where: { workout_plan_id: id } })]).toEqual([true, false, 2]);
    // Two asks under one key at the same moment (two quick taps): never two.
    const id2 = await make(); const k = randomUUID();
    const both = await Promise.all([1, 2, 3].map(() => call('POST', `/workout-plans/${id2}/assignments`, body, k)));
    console.info(`LO-ASSIGN three asks at once under one key: ${both.map((r) => r.status).sort().join(',')}`);
    expect(await prisma.clientWorkoutAssignment.count({ where: { workout_plan_id: id2 } })).toBe(1);
    expect((await call('POST', `/workout-plans/${id2}/assignments`, body, k)).status).toBe(201);
    expect(await prisma.clientWorkoutAssignment.count({ where: { workout_plan_id: id2 } })).toBe(1);
  });

  const autosaveBody = (head: number, token: string, ids: string[], note: string, name: string) => ({
    base_revision_index: head, lock_token: token, cause: 'autosave',
    ops: [{ op: 'plan_meta', meta: { name } }, { op: 'upsert_exercise', row_id: ids[0], payload: { exercise_external_id: 'bench', order: 1, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, notes: note } }],
  });
  /** The page's own order: a refused first autosave tells the head; it reads; it saves; then "Save changes". */
  const ready = async () => {
    const id = await make();
    const ids = async () => ((await call('GET', `/workout-plans/${id}`)).body.exercises as { id: string }[]).map((e) => e.id);
    const first = await call('PATCH', `/workout-plans/${id}/autosave`, autosaveBody(0, '0'.repeat(16), await ids(), 'one', 'Leg day'), randomUUID());
    expect(first.status).toBe(409);
    return { id, ids, head: first.body.head_revision_index as number, token: first.body.lock_token as string };
  };
  it('one after the other, as the page does it now: 40 saves, none refused, the newer words on the server', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 40; i += 1) {
      const s = await ready();
      const a = await call('PATCH', `/workout-plans/${s.id}/autosave`, autosaveBody(s.head, s.token, await s.ids(), 'older', 'Older name'), randomUUID());
      const n = await call('PATCH', `/workout-plans/${s.id}`, { name: 'Newer name', type: 'strength', duration_estimate_minutes: 45 }, randomUUID());
      const l = await call('PUT', `/workout-plans/${s.id}/exercises`, { rows: rows('newer') }, randomUUID());
      const at = await live(s.id); const k = `${a.status},${n.status},${l.status},${at.name},${at.rows[0].split('|').pop()}`; seen[k] = (seen[k] ?? 0) + 1;
    }
    console.info(`LO-ORDER one after the other ${JSON.stringify(seen)}`);
    expect(seen).toEqual({ '200,200,200,Newer name,newer': 40 });
  }, 120_000);
  it('the control, the page before: the autosave and the two saves meet', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 60; i += 1) {
      const s = await ready(); const ids = await s.ids();
      const auto = (async () => { await new Promise((r) => setTimeout(r, i % 12)); return call('PATCH', `/workout-plans/${s.id}/autosave`, autosaveBody(s.head, s.token, ids, 'older', 'Older name'), randomUUID()); })();
      const n = await call('PATCH', `/workout-plans/${s.id}`, { name: 'Newer name', type: 'strength', duration_estimate_minutes: 45 }, randomUUID());
      const l = await call('PUT', `/workout-plans/${s.id}/exercises`, { rows: rows('newer') }, randomUUID());
      const a = await auto; const at = await live(s.id); const k = `autosave ${a.status}, name ${n.status}, list ${l.status}, ${at.name}, ${at.rows[0].split('|').pop()}`; seen[k] = (seen[k] ?? 0) + 1;
    }
    console.info(`LO-MEET ${JSON.stringify(seen)}`);
    expect(Object.keys(seen).length).toBeGreaterThan(0);
  }, 120_000);
});
