// @ts-nocheck
/**
 * AUDIT LS round 2 on growth-project-mobile#1165: the phone's four plan writes, in the form phone main sends them and in the new
 * one, on the server's own controllers, services, checks and error filter, over HTTP, on the replayed migration chain. Then the
 * real page of the phone (that pull request's head, and the head before it) saves over the same HTTP. Only the login is a stand-in.
 */
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { copyFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { MwbAutosaveUndoFeatureGuard } from '../../src/workout-builder/workout-builder-autosave-feature.guard';
import { WorkoutBuilderAutosaveController } from '../../src/workout-builder/workout-builder-autosave.controller';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderController } from '../../src/workout-builder/workout-builder.controller';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const URL_ = liveTestDatabaseUrl({ required: true } as never);
const HEAD = 'ea420e80c602d645daee13afc8da0523db6a35f9';
const BEFORE = '50ea5c7505340df7603eb61f9253cce63616160d';
const PHONE = '/tmp/phone1165';
const say = (line: string) => process.stdout.write(`\u25CF ${line}\n`);

describe('AUDIT LS round 2 on #1165', () => {
  // The runner gives one connection; writes that meet would then queue in the pool and never meet in the database.
  const prisma = new PrismaService({ datasources: { db: { url: URL_.replace('connection_limit=1', 'connection_limit=12') } } } as never);
  const [coach, client] = [randomUUID(), randomUUID()];
  let app: INestApplication; let api = '';
  let pushes = 0;
  const log: { at: number; end: number; what: string; plan: string; status: number }[] = [];
  const ask = async (method: string, url: string, body?: unknown, key?: string) => {
    const res = await fetch(api + url, { method, headers: { authorization: `${coach} coach`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : undefined) as any };
  };
  const run = (cmd: string, args: string[], cwd: string, env: object = {}) => new Promise<{ code: number; out: string }>((done) => {
    const { JEST_WORKER_ID: _, NODE_OPTIONS: __, TEST_DATABASE_URL: ___, NODE_ENV: ____, ...rest } = process.env;
    const child = spawn(cmd, args, { cwd, env: { ...rest, ...env } as NodeJS.ProcessEnv });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => done({ code: code ?? 1, out }));
  });

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'audit-only';
    for (const [id, role, coach_id] of [[coach, 'coach', null], [client, 'student', coach]] as const) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } as never });
    }
    const scope = new SubCoachScopeService(prisma);
    const count = new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : async () => { if (name === 'sendPush') pushes += 1; }) });
    const builder = new WorkoutBuilderService(prisma, undefined, scope, count as never);
    const autosave = new WorkoutBuilderAutosaveService(prisma, builder, new Proxy({}, { get: () => () => undefined }) as never, scope as never);
    const module = await Test.createTestingModule({
      controllers: [WorkoutBuilderController, WorkoutBuilderAutosaveController],
      providers: [RolesGuard, MwbAutosaveUndoFeatureGuard, { provide: WorkoutBuilderService, useValue: builder }, { provide: WorkoutBuilderAutosaveService, useValue: autosave }],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest(); const [id, role] = String(req.headers.authorization).split(' '); return (req.user = { id, role });
    } }).compile();
    app = module.createNestApplication({ logger: false });
    app.use((req: any, res: any, next: () => void) => {
      if (req.method === 'GET') return next();
      const line = { at: Date.now(), end: 0, what: `${req.method} ${String(req.url).replace(/[0-9a-f-]{36}/, ':id')}`, plan: /[0-9a-f-]{36}/.exec(req.url)?.[0] ?? '', status: 0 };
      log.push(line); res.on('finish', () => { line.end = Date.now(); line.status = res.statusCode; }); next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    api = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 120_000);
  afterAll(async () => { await app?.close(); await prisma.$disconnect(); });

  it('the four writes: the form of phone main, the new one, the same key again, the same key with other content', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const row = (sets: number) => ({ exercise_external_id: 'seed:legs-001', order: 1, sets, reps_or_duration_seconds: 10, rest_seconds: 60 });
    const meta = { name: 'Leg day', type: 'strength', duration_estimate_minutes: 45 };
    const table: Record<string, unknown[]> = {};
    const k1 = randomUUID();
    const c = [await ask('POST', '/workout-plans', meta), await ask('POST', '/workout-plans', meta, k1), await ask('POST', '/workout-plans', meta, k1), await ask('POST', '/workout-plans', { ...meta, name: 'Other' }, k1)];
    const id = c[1].data.id as string;
    table.create = [...c.map((x) => x.status), c[2].data.id === id, c[3].data.id === id, c[3].data.name];
    const n = [await ask('PATCH', `/workout-plans/${id}`, meta), await ask('PATCH', `/workout-plans/${id}`, { ...meta, duration_estimate_minutes: null }, randomUUID())];
    table.name = [...n.map((x) => x.status), n[1].data.duration_estimate_minutes, Array.isArray(n[1].data.exercises)];
    const k2 = randomUUID(); const list = `/workout-plans/${id}/exercises`;
    const l = [await ask('PUT', list, [row(3)]), await ask('PUT', list, [row(3)], randomUUID()), await ask('PUT', list, { rows: [row(3)] }, k2), await ask('PUT', list, { rows: [row(3)] }, k2), await ask('PUT', list, { rows: [] }, randomUUID()), await ask('PUT', list, { rows: [row(3)] }, randomUUID())];
    table.list = [...l.map((x) => x.status), l[2].data.length, l[2].data[0].id === l[3].data[0].id, l[4].data.length];
    const k3 = randomUUID(); const give = `/workout-plans/${id}/assignments`; const to = { client_id: client, scheduled_for: day };
    const p0 = pushes;
    const a = [await ask('POST', give, to), await ask('POST', give, to, k3), await ask('POST', give, to, k3)];
    await ask('PUT', list, { rows: [row(5)] }, randomUUID());
    const [a4, a5] = [await ask('POST', give, to, k3), await ask('POST', give, to, randomUUID())];
    await new Promise((r) => setTimeout(r, 300));
    const frozen = async (x: any) => ((await prisma.clientWorkoutAssignmentSnapshot.findUnique({ where: { assignment_id: x.data.id } })) as any).exercises_json.map((e: any) => e.sets);
    table.assign = [...a.map((x) => x.status), a[1].data.id === a[2].data.id, a4.data.id === a[1].data.id, await frozen(a[1]), a5.data.id === a[1].data.id, await frozen(a5), `pushes ${pushes - p0}`];
    // Two at one moment under one key.
    const k4 = randomUUID(); const two = await Promise.all([ask('POST', give, to, k4), ask('POST', give, to, k4)]);
    table.together = [two.map((x) => x.status).sort().join('+'), (await ask('POST', give, to, k4)).status, await prisma.clientWorkoutAssignment.count({ where: { workout_plan_id: id } })];
    Object.entries(table).forEach(([name, row_]) => say(`FORMS ${name} ${JSON.stringify(row_)}`));
    expect(table).toEqual({
      create: [400, 201, 201, 201, true, true, 'Leg day'], name: [400, 200, null, true], list: [400, 400, 200, 200, 200, 200, 1, true, 0],
      assign: [400, 201, 201, true, true, [3], false, [5], 'pushes 2'], together: [expect.stringMatching(/^201\+(201|409)$/), 201, 3],
    });
  }, 60_000);

  it('the list saves of different workouts in one moment: what the server refuses', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push((await ask('POST', '/workout-plans', { name: `Plan ${i}`, type: 'strength' }, randomUUID())).data.id);
    const rows = [1, 2, 3].map((order) => ({ exercise_external_id: 'seed:legs-001', order, sets: 3, reps_or_duration_seconds: 10, rest_seconds: 60 }));
    for (const n of [1, 2, 4]) {
      const codes: Record<string, number> = {};
      for (let turn = 0; turn < 40; turn += 1) (await Promise.all(ids.slice(0, n).map((id) => ask('PUT', `/workout-plans/${id}/exercises`, { rows }, randomUUID())))).forEach((r) => { codes[r.status] = (codes[r.status] ?? 0) + 1; });
      say(`LISTS of ${n} different workouts in one moment, 40 times: ${JSON.stringify(codes)}`);
    }
  }, 120_000);

  it('the real page on this server: the head, one page at a time', async () => {
    const test = join(__dirname, 'audit1165/live.test.tsx.txt'); const place = 'src/screens/coach/__tests__/auditLSr2Live.test.tsx';
    const git = (...args: string[]) => run('git', args, PHONE);
    await run('mkdir', ['-p', PHONE], '/tmp'); await git('init', '-q'); await git('remote', 'add', 'origin', 'https://github.com/BradleyGleavePortfolio/growth-project-mobile');
    for (const [code, sha] of [['head', HEAD]] as const) {
      const got = await git('fetch', '-q', '--depth', '1', 'origin', sha); await git('checkout', '-q', '-f', sha);
      const at = (await git('rev-parse', 'HEAD')).out.trim(); say(`PHONE ${code} at ${at} ${got.code ? got.out.slice(-200) : ''}`); expect(at).toBe(sha);
      if (code === 'head') { const ci = await run('npm', ['ci', '--no-audit', '--no-fund'], PHONE); say(`PHONE npm ci ended with ${ci.code}`); expect(ci.code).toBe(0); }
      copyFileSync(test, join(PHONE, place));
      const out = `/tmp/live-${code}.jsonl`; const from = log.length;
      const live = JSON.stringify({ api, coach, client, out, code });
      // One page at a time, as one coach works: whatever the server refuses now, the page has met itself.
      const runs: { code: number; out: string }[] = [];
      for (const k of [0, 1, 2, 3]) runs.push(await run('npx', ['jest', '--ci', '--runInBand', '--forceExit', place], PHONE, { LS_LIVE: live, LS_RUN: String(k), CI: 'true' }));
      runs.forEach((r, k) => { say(`PHONE ${code} run ${k} ended with ${r.code}: ${(/Tests: .*/.exec(r.out) ?? ['no result'])[0]}`); if (r.code) r.out.split('\n').filter((l) => /\u25CF|Error|expect|Received|Expected/.test(l)).slice(0, 12).forEach((l) => say(`  ${k}: ${l.trim().slice(0, 220)}`)); });
      const rows = existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
      for (const kind of ['quick', 'name', 'again']) {
        const of = rows.filter((r) => r.kind === kind);
        const no = (f: (r: any) => boolean) => of.filter(f).length;
        say(`LIVE ${code} ${kind}: ${of.length} saves; "Plan saved" ${no((r) => r.told === 'Plan saved')}; a 500 ${no((r) => r.codes.some((c: string) => / 5/.test(c)))}; not true at "Plan saved" ${no((r) => r.told === 'Plan saved' && !r.saved)}; wrong in the end ${no((r) => !r.end)}; two writes on their way at once ${no((r) => r.met.length > 0)}${kind === 'again' ? `; opened before the answer ${no((r) => r.sign !== 'late')}, said ${[...new Set(of.map((r) => r.sign))].join('/')}` : ''}`);
        of.filter((r) => r.told !== 'Plan saved' || !r.saved || !r.end).slice(0, 6).forEach((r) => say(`  LIVE ${code} ${kind} ${r.what}: ${r.told}, saved ${r.saved}, end ${r.end}, ${r.codes.join(' ')}, met ${r.met.join(' ')}`));
      }
      for (const r of rows.filter((x) => x.kind === 'assign')) {
        const all = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: r.plan } });
        const sets = await Promise.all(all.map(async (a) => ((await prisma.clientWorkoutAssignmentSnapshot.findUnique({ where: { assignment_id: a.id } })) as any).exercises_json.map((e: any) => e.sets).join()));
        say(`LIVE ${code} assign, ${r.what}: ${all.length} for the client, sets ${sets.join(' and ')}; ${r.codes.join(' ')}; said "${r.first}" then "${r.second}"`);
      }
      for (const r of rows.filter((x) => x.kind === 'create')) say(`LIVE ${code} create, ${r.what}: ${await prisma.workoutPlan.count({ where: { coach_id: coach, name: 'Leg day new' } })} made so far; ${r.first} then ${r.told}; ${r.codes.join(' ')}`);
      const writes = log.slice(from).filter((l) => l.plan); let met = 0;
      writes.forEach((a, i) => writes.slice(i + 1, i + 60).forEach((b) => { if (a.plan === b.plan && b.at < a.end) met += 1; }));
      const codes: Record<string, number> = {}; writes.forEach((l) => { const c = `${l.what} ${l.status}`; codes[c] = (codes[c] ?? 0) + 1; });
      say(`SERVER ${code}: ${writes.length} writes, ${met} pairs of one plan at work at once; ${JSON.stringify(codes)}`);
    }
  }, 1_500_000);
});
