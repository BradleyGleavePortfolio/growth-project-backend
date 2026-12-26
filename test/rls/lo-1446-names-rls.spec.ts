/**
 * COPY-WEEK-BE: a coach copies a whole week of a program into other weeks in one step, and takes that step back.
 * The two routes over HTTP with the real service and the API's own validation pipe, on tables in memory; only the login is
 * a stand-in. Every case is named after the point of the order it holds. The live half (locks, races, packages, speed)
 * is test/rls/program-week-copy-rls.spec.ts.
 */
import { randomUUID } from 'crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { ProgramLibraryController } from '../../src/workout-builder/program-library.controller';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { stub } from '../utils/trial-fakes';

type Row = Record<string, unknown>;
const KIM = 'coach-kim';
const TEAM = 'coach-on-the-team';
const P = randomUUID();
const EX = {
  exercise_external_id: 'seed:legs-001',
  order: 1,
  sets: 4,
  reps_or_duration_seconds: 40,
  weight_lbs: 62.5,
  rest_seconds: 90,
  superset_group_id: null as string | null,
  notes: 'Slow down.',
  alternative_external_ids: ['seed:legs-002', 'plank'],
  unit: 'seconds',
};

/** The tables this service reads and writes, with the few filters it uses. */
function tables() {
  const t: Record<string, Row[]> = { program: [], plan: [], exercise: [], planRev: [], rev: [] };
  const log: string[] = [];
  const fits = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, c]) => {
      if (k === 'OR') return (c as Row[]).some((w) => fits(row, w));
      const v = row[k] ?? null;
      if (!c || typeof c !== 'object') return v === (c ?? null);
      const f = c as { in?: unknown[]; not?: unknown };
      return f.in ? f.in.includes(v) : 'not' in f ? v !== f.not : true;
    });
  const write = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      const by = (v as { increment?: number } | null)?.increment;
      row[k] = by ? Number(row[k]) + by : v;
    }
    return { ...row };
  };
  const by = (orderBy: unknown) => {
    const keys = [orderBy].flat().flatMap((o) => Object.entries((o ?? {}) as Row));
    return (a: Row, b: Row) => {
      for (const [k, dir] of keys)
        if (a[k] !== b[k]) return (Number(a[k]) - Number(b[k])) * (dir === 'desc' ? -1 : 1);
      return 0;
    };
  };
  const table = (name: string, more: (row: Row) => Row = () => ({})) => {
    const find = ({ where, orderBy }: { where?: Row; orderBy?: unknown } = {}) =>
      t[name]
        .filter((r) => fits(r, where))
        .sort(by(orderBy))
        .map((r) => ({ ...r, ...more(r) }));
    const put = (data: Row) => t[name].push({ created_at: new Date(), ...data });
    return {
      findMany: async (q: Row) => find(q),
      findFirst: async (q: Row) => find(q)[0] ?? null,
      findUnique: async (q: Row) => find(q)[0] ?? null,
      findUniqueOrThrow: async (q: Row) => find(q)[0],
      count: async (q: Row) => find(q).length,
      groupBy: async () => [],
      create: async ({ data }: { data: Row }) => (put(data), data),
      createMany: async ({ data }: { data: Row[] }) => (data.forEach(put), { count: data.length }),
      update: async ({ where, data }: { where: Row; data: Row }) =>
        write(t[name].filter((r) => fits(r, where))[0], data),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const hit = t[name].filter((r) => fits(r, where));
        log.push(`${name}:${data.archived_at ? 'archive' : 'bring back'}:${hit.length}`);
        hit.forEach((r) => write(r, data));
        return { count: hit.length };
      },
    };
  };
  const exercisesOf = (p: Row) => {
    const exercises = t.exercise.filter((e) => e.workout_plan_id === p.id && !e.archived_at);
    return { exercises, _count: { exercises: exercises.length } };
  };
  const role = 'coach';
  const db = {
    user: {
      findUnique: async ({ where }: { where: Row }) => ({
        ...where,
        role,
        coach_id: where.id === TEAM ? KIM : null,
      }),
    },
    workoutProgram: table('program'),
    workoutPlan: table('plan', exercisesOf),
    workoutPlanExercise: table('exercise'),
    workoutPlanRevision: table('planRev'),
    workoutProgramRevision: table('rev'),
    coachPackageContent: {
      groupBy: async () => [],
      findMany: async () => [],
      count: async () => 0,
    },
    $executeRaw: async () => 1,
    // The row locks: of the program, and of made plans nobody has changed.
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (!sql.join('?').includes('"WorkoutPlan"'))
        return t.program.filter((r) => values.includes(r.id));
      const ids = values.flatMap((v) => (v as { values?: unknown[] })?.values ?? [v]);
      const same = (r: Row) => Number(r.created_at) === Number(r.updated_at);
      return t.plan.filter(
        (r) => ids.includes(r.id) && !r.archived_at && r.version === 1 && same(r),
      );
    },
    $transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => run(db),
  };
  return { t, log, db };
}

describe('COPY-WEEK: a whole week is copied in one step, and back', () => {
  let app: INestApplication;
  let mem: ReturnType<typeof tables>;

  const call = async (path: string, body: object, who = KIM) => {
    const headers = {
      'content-type': 'application/json',
      authorization: who,
      'idempotency-key': randomUUID(),
    };
    const url = `${await app.getUrl()}/v1/coach/programs/${P}/weeks/${path}`;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const copy = (week: number | string, into: unknown, if_filled = 'replace', who = KIM) =>
    call(`${week}/copy`, { into, if_filled }, who);
  const undo = (version: unknown, who = KIM) => call('copy/undo', { version }, who);
  const refused = (status: number, code: string) => ({
    status,
    body: expect.objectContaining({ code }),
  });

  /** A workout of the program as setDay leaves it. */
  const day = (week_index: number, day_index: number, name: string, exercises: object[] = [EX]) => {
    const at = new Date('2026-12-01T10:00:00Z');
    const own = { id: randomUUID(), coach_id: KIM, program_id: P, week_index, day_index, name };
    const rest = {
      type: 'strength',
      duration_estimate_minutes: 45,
      day_note: 'Bring a towel.',
      version: 3,
    };
    mem.t.plan.push({ ...own, ...rest, archived_at: null, created_at: at, updated_at: at });
    exercises.forEach((e) =>
      mem.t.exercise.push({ ...e, id: randomUUID(), workout_plan_id: own.id }),
    );
    return own.id;
  };
  const program = () => mem.t.program[0];
  const live = (week?: number) =>
    mem.t.plan.filter((p) => !p.archived_at && (week === undefined || p.week_index === week));
  const exercisesOf = (id: unknown) => mem.t.exercise.filter((e) => e.workout_plan_id === id);
  const all = () => JSON.stringify(mem.t);

  beforeAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    // One service, on the tables of the case that runs.
    const db = new Proxy({}, { get: (_t, name) => Reflect.get(mem.db, name) });
    const ledger = {
      withIdempotency: (_u: string, _r: string, _k: string, op: () => unknown) => op(),
    };
    const seat = {
      getHeadCoachIdForSubCoach: async () => KIM,
      getAuthorizedClientIds: async () => [],
    };
    const library = new ProgramLibraryService(stub(db), stub(ledger), stub({}), stub(seat));
    const login = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = { id: req.headers.authorization, role: 'coach' };
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: [ProgramLibraryController],
      providers: [{ provide: ProgramLibraryService, useValue: library }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  afterAll(() => app.close());

  beforeEach(() => {
    mem = tables();
    const own = {
      id: P,
      coach_id: KIM,
      owner_user_id: KIM,
      visibility: 'tenant_shared',
      is_template: true,
    };
    const rest = { name: 'Base', weeks: 6, days_per_week: 3, version: 5, archived_at: null };
    mem.t.program.push({ ...own, ...rest, updated_at: new Date() });
    mem.t.rev.push({
      id: 'r',
      created_at: new Date(),
      program_id: P,
      revision_index: 4,
      cause: 'manual_edit',
      structure_json: {},
    });
  });

  it('point 2: every field of a workout comes along; a superset gets a group of its own; a name with a place gets the new place', async () => {
    const pair = { ...EX, superset_group_id: 'old', weight_lbs: null, unit: 'reps' };
    const from = day(0, 1, 'Week 1, Day 2', [
      { ...pair, order: 1 },
      { ...pair, order: 2 },
      { ...EX, order: 3 },
    ]);
    day(0, 4, 'Heavy legs');
    day(0, 5, 'Rest walk', []);
    const res = await copy(0, [4, 2]);
    expect(res.status).toBe(201);
    expect(res.body.copy).toEqual({ version: 6, weeks: 2, copied: 6, replaced: 0, kept: 0 });
    expect(live(4).map((p) => [p.day_index, p.name])).toEqual([
      [1, 'Week 5, Day 2'],
      [4, 'Heavy legs'],
      [5, 'Rest walk'],
    ]);
    expect(live(2)[0].name).toBe('Week 3, Day 2');
    const groups = [2, 4].map((week) => {
      const made = live(week)[0];
      const like = {
        type: 'strength',
        duration_estimate_minutes: 45,
        day_note: 'Bring a towel.',
        version: 1,
      };
      expect(made).toMatchObject({
        ...like,
        coach_id: KIM,
        is_template: true,
        cloned_from_plan_id: from,
      });
      const [a, b, c] = exercisesOf(made.id);
      const group = a.superset_group_id;
      expect(group).toEqual(expect.any(String));
      expect(a).toEqual({
        ...pair,
        order: 1,
        superset_group_id: group,
        workout_plan_id: made.id,
        created_at: a.created_at,
      });
      expect(b.superset_group_id).toBe(group);
      expect(c).toMatchObject({ ...EX, order: 3 });
      const first = mem.t.planRev.find((r) => r.id === made.head_revision_id);
      expect(first).toMatchObject({ workout_plan_id: made.id, revision_index: 0, cause: 'clone' });
      expect(first?.exercises_json).toHaveLength(3);
      expect(first?.plan_meta_json).toMatchObject({
        name: made.name,
        week_index: week,
        day_index: 1,
      });
      return group;
    });
    expect(new Set([...groups, 'old']).size).toBe(3);
    expect(exercisesOf(live(4)[2].id)).toEqual([]);
  });

  it('point 2: a name with a place and without the comma gets the new place too; a name the coach gave stays', async () => {
    day(0, 1, 'Week 1 Day 2');
    day(0, 2, 'Week 1 Day 3 legs');
    day(0, 3, 'My Week 1, Day 4');
    expect((await copy(0, [2])).status).toBe(201);
    expect(live(2).map((p) => p.name)).toEqual([
      'Week 3, Day 2',
      'Week 1 Day 3 legs',
      'My Week 1, Day 4',
    ]);
  });

  it('LO names: only a name that is its place and nothing else follows the copy', async () => {
    const names = ['Week 2 Day 3', 'week 2 day 3', 'Week 2, Day 3 legs', 'Heavy legs', 'Week 2,Day 3', 'Week 2  Day 3', 'Week 02 Day 10'];
    names.forEach((n, i) => day(1, i, n));
    const res = await copy(1, [3]);
    expect(res.status).toBe(201);
    const got = live(3).map((p) => p.name);
    process.stdout.write(`LO names ${JSON.stringify(got)}\n`);
    expect(got).toEqual(['Week 4, Day 1', 'week 2 day 3', 'Week 2, Day 3 legs', 'Heavy legs', 'Week 2,Day 3', 'Week 2  Day 3', 'Week 4, Day 7']);
    expect(live(1).map((p) => p.name)).toEqual(names);
  });

  it('point 3: "replace" puts the copy there, "keep" leaves it, and a day on which the week rests is never touched', async () => {
    day(0, 0, 'Push');
    day(0, 2, 'Pull');
    const own = day(1, 0, 'Own push');
    const onRest = day(1, 6, 'Sunday run');
    const kept = await copy(0, [1, 2], 'keep');
    expect(kept.body.copy).toEqual({ version: 6, weeks: 2, copied: 3, replaced: 0, kept: 1 });
    expect(
      live(1)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Own push', 'Pull', 'Sunday run']);
    const put = await copy(0, [1], 'replace');
    expect(put.body.copy).toEqual({ version: 7, weeks: 1, copied: 2, replaced: 2, kept: 0 });
    expect(
      live(1)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Pull', 'Push', 'Sunday run']);
    expect(live(1).map((p) => p.id)).toContain(onRest);
    expect(mem.t.plan.find((p) => p.id === own)?.archived_at).toBeInstanceOf(Date);
  });

  it.each<[string, () => Promise<unknown>, number, string]>([
    ['no week', () => copy(0, []), 400, 'copy_week_target'],
    ['the week itself', () => copy(0, [1, 0]), 400, 'copy_week_target'],
    ['one week twice', () => copy(0, [2, 2]), 400, 'copy_week_target'],
    ['past the end', () => copy(0, [1, 6]), 400, 'program_day_out_of_range'],
    ['before the start', () => copy(0, [-1]), 400, 'program_day_out_of_range'],
    ['a source past the end', () => copy(6, [1]), 400, 'program_day_out_of_range'],
    ['an empty week', () => copy(3, [1]), 409, 'copy_week_empty'],
    ['every day filled, with keep', () => copy(0, [1], 'keep'), 409, 'copy_week_nothing'],
  ])('point 4: %s is refused and nothing is written', async (_name, press, status, code) => {
    day(0, 0, 'Push');
    day(1, 0, 'Own push');
    const before = all();
    expect(await press()).toMatchObject(refused(status, code));
    expect(all()).toBe(before);
  });

  it('point 4: what is no list of weeks is refused before the service', async () => {
    day(0, 0, 'Push');
    const before = all();
    const many = Array.from({ length: 52 }, (_, i) => i);
    for (const into of [[1.5], ['x'], 'all', undefined, many])
      expect((await copy(0, into)).status).toBe(400);
    expect((await copy('1.5', [1])).status).toBe(400);
    expect((await copy(0, [1], 'add')).status).toBe(400);
    for (const version of [undefined, 0, 'x']) expect((await undo(version)).status).toBe(400);
    expect(all()).toBe(before);
  });

  it('point 6: the row of the history names what the copy did; undo archives first, then brings back, in one more step', async () => {
    day(0, 0, 'Push');
    const own = day(1, 0, 'Own push');
    const { body } = await copy(0, [1, 2]);
    const made = live()
      .filter((p) => p.week_index !== 0)
      .map((p) => p.id);
    expect(mem.t.rev).toHaveLength(2);
    expect(mem.t.rev[1]).toMatchObject({ revision_index: 5, cause: 'manual_edit', author_id: KIM });
    const row = mem.t.rev[1].structure_json as Row;
    expect(row.copy).toEqual({ from: 0, into: [1, 2], made, replaced: [own] });
    expect(row).toMatchObject({
      name: 'Base',
      weeks: 6,
      days: [{ week_index: 0 }, { week_index: 1 }, { week_index: 2 }],
    });
    mem.log.length = 0;
    const back = await undo(body.copy.version);
    expect(back.status).toBe(201);
    expect(back.body.program.days.map((d: Row) => d.name)).toEqual(['Push', 'Own push']);
    expect(mem.log).toEqual(['plan:archive:2', 'plan:bring back:1']);
    expect(live(1).map((p) => p.id)).toEqual([own]);
    expect(program().version).toBe(7);
    expect(mem.t.rev[2]).toMatchObject({ revision_index: 6, cause: 'undo' });
    expect(mem.t.rev[2].structure_json).not.toHaveProperty('copy');
  });

  it.each<[string, (made: Row) => unknown]>([
    ['the program has another version', () => (program().version = 7)],
    [
      'the newest row is not the copy',
      () => mem.t.rev.push({ program_id: P, revision_index: 9, structure_json: {} }),
    ],
    ['a copy was saved', (made) => (made.version = 2)],
    [
      'a copy was renamed without a new version',
      (made) => (made.updated_at = new Date(Date.now() + 5000)),
    ],
    ['a copy was taken out by the old route', (made) => (made.archived_at = new Date())],
    ['another day was taken out by the old route', () => (live(0)[0].archived_at = new Date())],
  ])('point 6: undo is refused when %s, and nothing is written', async (_name, change) => {
    day(0, 0, 'Push');
    day(1, 0, 'Own push');
    expect((await copy(0, [1])).status).toBe(201);
    change(live(1)[0]);
    const before = all();
    expect(await undo(6)).toMatchObject(refused(409, 'copy_undo_gone'));
    expect(all()).toBe(before);
  });

  it('point 7: undo twice changes nothing the second time; an undo of a program never copied neither', async () => {
    day(0, 0, 'Push');
    expect(await undo(5)).toMatchObject(refused(409, 'copy_undo_gone'));
    await copy(0, [1]);
    expect((await undo(6)).status).toBe(201);
    const before = all();
    for (const version of [6, 7])
      expect(await undo(version)).toMatchObject(refused(409, 'copy_undo_gone'));
    expect(all()).toBe(before);
  });

  it('point 10: a team member who may only read cannot copy or undo; an archived program neither', async () => {
    day(0, 0, 'Push');
    expect(await copy(0, [1], 'keep', TEAM)).toMatchObject(refused(403, 'program_read_only'));
    expect(await undo(5, TEAM)).toMatchObject(refused(403, 'program_read_only'));
    expect(await copy(0, [1], 'keep', 'stranger')).toMatchObject(refused(404, 'program_not_found'));
    program().archived_at = new Date();
    expect(await copy(0, [1])).toMatchObject(refused(409, 'program_archived'));
    expect(await undo(5)).toMatchObject(refused(409, 'program_archived'));
  });

  it('point 12: the history page reads the new rows as it reads all others, without the ids', async () => {
    day(0, 0, 'Push');
    await copy(0, [1, 2]);
    await undo(6);
    const headers = { authorization: KIM };
    const { items } = await (
      await fetch(`${await app.getUrl()}/v1/coach/programs/${P}/revisions`, { headers })
    ).json();
    const line = {
      author_kind: 'coach',
      created_at: expect.any(String),
      name: 'Base',
      weeks: 6,
      days_per_week: 3,
    };
    expect(items.slice(0, 2)).toEqual([
      { ...line, revision_index: 6, cause: 'undo', day_count: 1 },
      { ...line, revision_index: 5, cause: 'manual_edit', day_count: 3 },
    ]);
  });
});
