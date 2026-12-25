// @ts-nocheck
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { line, phoneOps } from '../utils/phone-save-ops';

const DB_URL = liveTestDatabaseUrl();
describe('ATTACK SWAP-ONE-UNDO', () => {
  const quiet = { capture: () => undefined, createNotification: async () => ({}) } as never;
  const server = () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const scope = new SubCoachScopeService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope);
    const autosave = new WorkoutBuilderAutosaveService(prisma, builder, quiet, scope);
    const library = new ProgramLibraryService(prisma, builder, new ProgramDeliveryService(prisma), scope);
    return { prisma, builder, autosave, library };
  };
  const servers = [server(), server(), server(), server()];
  const [{ prisma, builder, autosave, library }] = servers;
  const K = randomUUID();
  const person = async (coach_id: string | null, id = randomUUID()) => {
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, coach_id, role: coach_id ? 'student' : 'coach' } });
    return id;
  };
  const live = (workout_plan_id: string) =>
    prisma.workoutPlanExercise.findMany({ where: { workout_plan_id, archived_at: null }, orderBy: { order: 'asc' } });
  const bare = (rows) => rows.map((r, i) => ({
    n: r.exercise_external_id, at: i + 1, s: r.sets, d: r.reps_or_duration_seconds, w: r.weight_lbs == null ? null : Number(r.weight_lbs),
    r: r.rest_seconds, g: r.superset_group_id, t: r.notes, u: r.unit, a: r.alternative_external_ids ?? [],
  }));
  const head = async (id: string) => {
    const p = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const v = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: p.head_revision_id } });
    return { base_revision_index: v.revision_index, lock_token: computeLockToken(id, p.version, v.id) };
  };
  const save = async (id: string, ops: object[], by = autosave) =>
    by.applyAutosave(id, { userId: K }, { ...(await head(id)), cause: 'autosave', ops });
  const workout = async (list, orders = list.map((_, i) => i + 1)) => {
    const { id } = await builder.createPlan(K, { name: 'W', type: 'strength' });
    if (list.length) await builder.setExercises(K, id, list.map((r, i) => ({ ...r, order: orders[i] })));
    return id;
  };
  // mulberry32, so a red walk can be read again
  const dice = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const codes = (all) => all.map((r) => (r.status === 'fulfilled' ? 'ok' : `${r.reason?.status ?? ''} ${r.reason?.response?.code ?? r.reason?.message}`.slice(0, 160)));

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'swap-one-undo-test-secret-0123456789';
    await person(null, K);
  });
  afterAll(() => Promise.all(servers.map((s) => s.prisma.$disconnect())));

  it('A1 200 random walks of a phone', async () => {
    let [saves, news, moves, undos, reorders] = [0, 0, 0, 0, 0];
    for (let walk = 0; walk < 200; walk++) {
      const roll = dice(1000 + walk);
      const int = (n: number) => Math.floor(roll() * n);
      let made = 0;
      const fresh = () => line(`x-${walk}-${made++}`, {
        sets: 1 + int(6), reps_or_duration_seconds: 1 + int(60), weight_lbs: int(2) ? 5 * int(60) : null,
        rest_seconds: int(2) ? 30 * int(5) : null, superset_group_id: [null, null, 'A', 'B'][int(4)],
        notes: int(3) ? null : `note ${made}`, unit: int(4) ? 'reps' : 'seconds',
      });
      const first = Array.from({ length: int(7) }, () => ({ ...fresh(), alternative_external_ids: int(2) ? ['leg-press'] : [] }));
      let gap = 0;
      const id = await workout(first, first.map(() => (gap += 1 + int(4))));
      const seen = [{ at: (await head(id)).base_revision_index, rows: bare(await live(id)) }];
      for (let step = 0; step < 3; step++) {
        const before = await live(id);
        let after = [...before];
        for (let k = 0; k <= int(4); k++) {
          const what = int(6);
          const at = int(after.length + 1);
          if (what === 0) after.splice(at, 0, fresh());
          else if (what === 1) after.splice(at, 1);
          else if (what === 2 && after[at]) { const g = after[at].superset_group_id; after[at] = { ...fresh(), superset_group_id: g }; }
          else if (what === 3 && after[at]) after[at] = { ...after[at], sets: 1 + int(9), notes: `changed ${step}` };
          else if (after.length > 1) { const [r] = after.splice(int(after.length), 1); after.splice(int(after.length + 1), 0, r); moves++; }
        }
        const ops = phoneOps(before, after);
        if (!ops.length) continue;
        saves++; news += ops.filter((o) => o.op === 'upsert_exercise' && !o.row_id).length; reorders += ops.filter((o) => o.op === 'reorder').length;
        const at = (await head(id)).base_revision_index;
        await save(id, ops);
        const now = await live(id);
        const where = JSON.stringify({ walk, step, ops });
        expect({ where, rows: bare(now), orders: now.map((r) => r.order) }).toEqual({ where, rows: bare(after), orders: after.map((_, i) => i + 1) });
        expect((await head(id)).base_revision_index).toBe(at + 1);
        seen.push({ at: at + 1, rows: bare(now) });
      }
      for (const s of [...seen].reverse().slice(1)) {
        await autosave.applyUndo(id, { userId: K }, { to_revision_index: s.at });
        undos++;
        expect({ walk, rows: bare(await live(id)) }).toEqual({ walk, rows: s.rows });
      }
    }
    console.warn('ATTACK walks', JSON.stringify({ saves, news, moves, reorders, undos }));
  }, 540000);

  it('A2 four phones at once, 40 times: one stands, three get the 409, one version more', async () => {
    const got = {};
    for (let n = 0; n < 40; n++) {
      const id = await workout(['a', 'b', 'c'].map((x) => line(x)));
      const rows = await live(id);
      const at = await head(id);
      const ops = (i) => phoneOps(rows, rows.map((r, j) => (j === n % 3 ? line(`p${i}`) : r)));
      const all = await Promise.allSettled(servers.map((s, i) => s.autosave.applyAutosave(id, { userId: K }, { ...at, cause: 'autosave', ops: ops(i) })));
      for (const c of codes(all)) got[c] = (got[c] ?? 0) + 1;
      const kept = all.findIndex((r) => r.status === 'fulfilled');
      expect((await live(id)).map((r) => r.exercise_external_id)).toEqual(rows.map((r, j) => (j === n % 3 ? `p${kept}` : r.exercise_external_id)));
      expect((await head(id)).base_revision_index).toBe(at.base_revision_index + 1);
    }
    console.warn('ATTACK four at once', JSON.stringify(got));
    expect(Object.values(got).sort((a, b) => a - b)).toEqual([40, 120]);
  }, 240000);

  it('A3 a list of 60: a swap at 31, one more at 1, the last to the front', async () => {
    const id = await workout(Array.from({ length: 60 }, (_, i) => line(`e${i + 1}`)));
    for (const change of [(r) => r.map((x, i) => (i === 30 ? line('new-31') : x)), (r) => [line('new-1'), ...r], (r) => [r[r.length - 1], ...r.slice(0, -1)]]) {
      const before = await live(id);
      const after = change(before);
      const t = Date.now();
      await save(id, phoneOps(before, after));
      console.warn('ATTACK 60 rows', phoneOps(before, after).length, 'ops', Date.now() - t, 'ms');
      expect(bare(await live(id))).toEqual(bare(after));
    }
  }, 60000);

  it('A4 a save that takes out all rows and adds two; and one that empties', async () => {
    const id = await workout(['a', 'b', 'c', 'd'].map((x) => line(x)));
    const before = await live(id);
    const after = [line('n1'), line('n2')];
    await save(id, phoneOps(before, after));
    expect(bare(await live(id))).toEqual(bare(after));
    await save(id, phoneOps(await live(id), []));
    expect(await live(id)).toEqual([]);
    await autosave.applyUndo(id, { userId: K }, { to_revision_index: 1 });
    expect(bare(await live(id))).toEqual(bare(before));
  }, 60000);

  it('A5 saves, "Save changes", giving to one, to several and a program, all at once: no deadlock', async () => {
    const got = {};
    const note = (c) => (got[c] = (got[c] ?? 0) + 1);
    const { id: program } = await library.createProgram(K, { name: 'P', weeks: 1, days_per_week: 3 }, randomUUID());
    for (const d of [0, 1, 2]) await library.setDay(K, program, 0, d, { source: 'blank' }, randomUUID());
    const plans = (await prisma.workoutPlan.findMany({ where: { program_id: program }, orderBy: { day_index: 'asc' } })).map((p) => p.id);
    for (let n = 0; n < 30; n++) {
      const clients = [await person(K), await person(K), await person(K), await person(K)];
      const id = plans[n % 3];
      const rows = await live(id);
      const heads = await head(id);
      const day = '2026-10-15T00:00:00Z';
      const all = await Promise.allSettled([
        servers[1].autosave.applyAutosave(id, { userId: K }, { ...heads, cause: 'autosave', ops: [...phoneOps(rows, [line(`n${n}`), ...rows.slice(0, 5)]), { op: 'plan_meta', meta: { name: `Name ${n}`, day_note: `Note ${n}` } }] }),
        servers[2].builder.assignProgramToClient(K, program, { client_id: clients[0], start_date: '2026-10-12' }),
        servers[3].builder.assignPlanToSeveral(K, id, { client_ids: [clients[1], clients[2]], scheduled_for: day }).then((r) => { for (const x of r.results) if (x.status !== 'assigned') throw new Error(x.status); }),
        builder.assignPlan(K, id, { client_id: clients[3], scheduled_for: day }),
        servers[1].builder.setExercises(K, id, ['s1', 's2'].map((x, i) => ({ ...line(x), order: i + 1 }))),
      ]);
      codes(all).forEach((c, i) => note(`${['autosave', 'program', 'several', 'one', 'put'][i]}: ${c}`));
      // each frozen copy is one state of the workout: its name, note and rows are of one version
      const days = await prisma.clientWorkoutAssignment.findMany({ where: { client_id: { in: clients }, workout_plan_id: id }, include: { snapshot: true } });
      const versions = await prisma.workoutPlanRevision.findMany({ where: { workout_plan_id: id } });
      const states = versions.map((v) => JSON.stringify([v.plan_meta_json.name, v.plan_meta_json.day_note ?? null, v.exercises_json.map((r) => r.exercise_external_id)]));
      for (const d of days) {
        const mine = JSON.stringify([d.snapshot.plan_name, d.client_note, d.snapshot.exercises_json.map((r) => r.exercise_external_id)]);
        note(states.includes(mine) ? 'copy: one version' : 'copy: MIXED');
        if (!states.includes(mine)) console.warn('MIXED', mine, states.slice(-3));
      }
    }
    console.warn('ATTACK all at once', JSON.stringify(got));
    expect(Object.keys(got).filter((c) => /deadlock|40P01|timeout|MIXED|P20/i.test(c))).toEqual([]);
  }, 300000);
});
