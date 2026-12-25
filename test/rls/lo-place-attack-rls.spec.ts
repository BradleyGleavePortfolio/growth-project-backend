// @ts-nocheck
/** LO-SEAT, throwaway: the phone's own functions (diffWorkingCopy, storedCopy, layChanges) against the real services on Postgres. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService as Head } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderAutosaveService as Main } from '../lo/main-autosave';
import { WorkoutBuilderAutosaveService as BreakPlace } from '../lo/break-place';
import { WorkoutBuilderAutosaveService as BreakSort } from '../lo/break-sort';
import { WorkoutBuilderAutosaveService as BreakTie } from '../lo/break-tie';
import * as Today from '../lo/phone-diff';
import * as Fixed from '../lo/phone-diff-fixed';
import { WorkoutBuilderService as MainBuilder } from '../lo/main-builder';
let { diffWorkingCopy, layChanges, storedCopy } = Today;
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const say = (...a) => process.stdout.write(`LO-SAYS ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
/** mulberry32 */
const dice = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

(DB_URL ? describe : describe.skip)('LO-SEAT live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { capture: () => undefined };
  const made = (S) => new S(prisma, builder, quiet, scope);
  const head = made(Head), main = made(Main);
  const K = randomUUID();
  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'lo-seat-test-secret-0123456789abcdef';
    await prisma.user.create({ data: { id: K, supabase_id: K, email: `${K}@example.test`, name: 'Live person', role: 'coach' } });
  });
  afterAll(() => prisma.$disconnect());

  const SQUAT = { exercise_external_id: 'back-squat', sets: 4, reps_or_duration_seconds: 5, weight_lbs: 185, rest_seconds: 150, notes: 'Pause one second at the bottom.', superset_group_id: null, unit: 'reps', alternative_external_ids: ['leg-press', 'goblet-squat'] };
  const BENCH = { ...SQUAT, exercise_external_id: 'bench-press', sets: 3, reps_or_duration_seconds: 6, weight_lbs: 155.5, rest_seconds: 120, notes: null, alternative_external_ids: ['push-up'] };
  const inSet = (name, weight_lbs, notes) => ({ ...BENCH, exercise_external_id: name, weight_lbs, notes, rest_seconds: 0, superset_group_id: 'g1', alternative_external_ids: [`${name}-b`] });
  const PLANK = { ...BENCH, exercise_external_id: 'plank', unit: 'seconds', reps_or_duration_seconds: 45, weight_lbs: null, rest_seconds: null, alternative_external_ids: [] };
  const DAY = [SQUAT, BENCH, inSet('row', 95, 'Slow.'), inSet('press', 65, null), inSet('curl', 25, 'No swing.'), PLANK];

  const plan = async (rows, orders = rows.map((_, i) => i + 1)) => {
    const { id } = await builder.createPlan(K, { name: 'Lower A', type: 'strength' });
    await builder.setExercises(K, id, rows.map((r, i) => ({ ...r, order: orders[i] })));
    return id;
  };
  const live = (id) => prisma.workoutPlanExercise.findMany({ where: { workout_plan_id: id, archived_at: null }, orderBy: { order: 'asc' } });
  const bare = async (id) => (await live(id)).map(({ id: _i, workout_plan_id: _p, order: _o, ...r }) => r);
  const at = async (id) => {
    const p = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const rev = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: p.head_revision_id } });
    return { base_revision_index: rev.revision_index, lock_token: computeLockToken(id, p.version, rev.id) };
  };
  const send = async (service, id, ops) => service.applyAutosave(id, { userId: K }, { ...(await at(id)), cause: 'autosave', ops });
  const undoTo = (service, id, to) => service.applyUndo(id, { userId: K }, { to_revision_index: to });

  /** The page of the phone: its rows by their keys, the copy it saved last, and what it took out. */
  let keys = 0;
  const key = () => `k${(keys += 1)}`;
  const read = async (id) => {
    const p = await builder.getPlan(K, id); // as GET /workout-plans/:id
    return { meta: { name: p.name, type: p.type }, rows: p.exercises.map((e) => ({ key: key(), rowId: e.id, exerciseExternalId: e.exercise_external_id, sets: e.sets, repsOrDurationSeconds: e.reps_or_duration_seconds, unit: e.unit, restSeconds: e.rest_seconds, weightLbs: e.weight_lbs, supersetGroupId: e.superset_group_id, notes: e.notes })) };
  };
  const words = (rows) => rows.map((r) => [r.exerciseExternalId, r.sets, r.repsOrDurationSeconds, r.unit ?? 'reps', r.restSeconds, r.weightLbs, r.supersetGroupId, r.notes]);
  const phone = async (service, id) => {
    let base = await read(id), page = { ...base, rows: base.rows.map((r) => ({ ...r })), removed: [] };
    const self = {
      rows: () => page.rows,
      names: () => page.rows.map((r) => r.exerciseExternalId).join(' '),
      swap: (i, ex) => { const old = page.rows[i]; page = { ...page, removed: [...page.removed, old.key], rows: page.rows.map((r) => (r === old ? { ...r, key: key(), rowId: undefined, exerciseExternalId: ex, weightLbs: null, notes: null } : r)) }; },
      add: (ex) => { page = { ...page, rows: [...page.rows, { key: key(), exerciseExternalId: ex, sets: 3, repsOrDurationSeconds: 10, restSeconds: 60, weightLbs: null, supersetGroupId: null, notes: null }] }; },
      take: (i) => { page = { ...page, removed: [...page.removed, page.rows[i].key], rows: page.rows.filter((_, j) => j !== i) }; },
      move: (i, j) => { const rows = page.rows.slice(); rows.splice(j, 0, ...rows.splice(i, 1)); page = { ...page, rows }; },
      type: (i, more) => { page = { ...page, rows: page.rows.map((r, j) => (j === i ? { ...r, ...more } : r)) }; },
      name: (name) => { page = { ...page, meta: { ...page.meta, name } }; },
      /** The saves the phone sends until nothing is left to send: the coach's, and the ones made by the comparison after it. */
      save: async () => {
        const sent = [];
        for (let i = 0; i < 4; i += 1) {
          const ops = diffWorkingCopy(base, page);
          if (!ops.length) break;
          await send(service, id, ops); sent.push(ops);
          const laid = layChanges(await read(id), [{ base: storedCopy(base, page), mine: page, sent: [] }]);
          base = laid.base; page = laid.mine;
        }
        return sent;
      },
      undo: async () => { const { base_revision_index: h } = await at(id); await undoTo(service, id, h - 1); base = await read(id); page = { ...base, removed: [] }; },
    };
    return self;
  };

  it.each([0, 1, 2, 3, 4, 5].flatMap((i) => [[i, [1, 2, 3, 4, 5, 6]], [i, [2, 5, 9, 40, 41, 1000]]]))('LO1 swap of row %i, stored numbers %j: the new one in its place, all others untouched, one version; one Undo gives back every column', async (i, orders) => {
    const id = await plan(DAY, orders);
    const before = await bare(id); const p = await phone(head, id);
    p.swap(i, 'front-squat');
    const sent = await p.save();
    expect(sent.map((ops) => ops.map((o) => o.op))).toEqual([['upsert_exercise', 'remove_exercise']]);
    const after = await bare(id);
    expect(after.filter((_, j) => j !== i)).toEqual(before.filter((_, j) => j !== i));
    expect(after[i]).toEqual({ ...before[i], exercise_external_id: 'front-squat', weight_lbs: null, notes: null, alternative_external_ids: [] });
    expect((await live(id)).map((r) => r.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await at(id)).base_revision_index).toBe(2);
    await undoTo(head, id, 1);
    expect(await bare(id)).toEqual(before);
    const history = await head.listRevisions?.(id, { userId: K }).catch((e) => String(e));
    if (i === 0) say('history', orders, history);
  });

  it('LO2 two in a row, an exercise added and moved up, a superset built round a new one: each step alone, and back step by step', async () => {
    const id = await plan(DAY); const p = await phone(head, id);
    const states = [await bare(id)];
    const step = async (act) => { act(); const sent = await p.save(); expect(sent.length).toBe(1); states.push(await bare(id)); expect(states[states.length - 1].map((r) => r.exercise_external_id).join(' ')).toBe(p.names()); };
    await step(() => p.swap(0, 'front-squat'));
    await step(() => p.swap(1, 'dips'));
    await step(() => { p.add('lunge'); p.move(6, 0); });
    await step(() => { p.add('run'); p.move(7, 3); p.type(3, { supersetGroupId: 'g1' }); });
    await step(() => { p.swap(4, 'pulldown'); p.swap(6, 'curl-2'); p.take(0); });
    await step(() => { p.add('a'); p.add('b'); p.move(p.rows().length - 1, 0); });
    for (let i = states.length - 2; i >= 0; i -= 1) { await undoTo(head, id, i + 1); expect(await bare(id)).toEqual(states[i]); }
  });

  /** One act of a coach, by the dice. */
  const act = (p, roll, news = true) => {
    const n = p.rows().length; const pick = () => Math.floor(roll() * n);
    const kind = roll();
    const fresh = `x${Math.floor(roll() * 6)}`; // few names: the same exercise twice happens
    if (n === 0) return news ? p.add(fresh) : p.name(`N${Math.floor(roll() * 9)}`);
    if (news && kind < 0.25) return p.swap(pick(), fresh);
    if (news && kind < 0.4) { p.add(fresh); return p.move(n, Math.floor(roll() * (n + 1))); }
    if (kind < 0.55) return p.move(pick(), pick());
    if (kind < 0.65 && n > 1) return p.take(pick());
    if (kind < 0.7) return p.name(`N${Math.floor(roll() * 9)}`);
    return p.type(pick(), [{ weightLbs: Math.floor(roll() * 300) + 1 }, { notes: `n${Math.floor(roll() * 99)}` }, { sets: Math.floor(roll() * 9) + 1 }, { restSeconds: null }, { supersetGroupId: 'g9' }, { repsOrDurationSeconds: Math.floor(roll() * 20) + 1, unit: 'seconds' }][Math.floor(roll() * 6)]);
  };
  const walk = async (service, seed, count = { steps: 0, second: 0, wrongUndo: 0, wrongList: 0, second_dup: 0 }) => {
    const roll = dice(seed); const n = 1 + Math.floor(roll() * 6);
    const rows = Array.from({ length: n }, (_, i) => ({ ...DAY[Math.floor(roll() * DAY.length)], weight_lbs: Math.floor(roll() * 90) + 1, notes: `row ${i}` }));
    let o = 0; const orders = rows.map(() => (o += 1 + Math.floor(roll() * 5)));
    const id = await plan(rows, orders); const p = await phone(service, id);
    for (let s = 0; s < 4; s += 1) {
      const before = await bare(id);
      for (let k = 1 + Math.floor(roll() * 3); k > 0; k -= 1) act(p, roll);
      const wanted = words(p.rows()); const dup = new Set(wanted.map((w) => w[0])).size < wanted.length;
      const sent = await p.save();
      if (!sent.length) continue;
      count.steps += 1;
      if (sent.length > 1) { count.second += 1; if (dup) count.second_dup += 1; }
      const stored = words((await read(id)).rows);
      if (JSON.stringify(stored) !== JSON.stringify(wanted)) count.wrongList += 1;
      await p.undo();
      if (JSON.stringify(await bare(id)) !== JSON.stringify(before)) count.wrongUndo += 1;
      if (roll() < 0.7) { const h = (await at(id)).base_revision_index; await undoTo(service, id, h - 1); const again = await phone(service, id); Object.assign(p, again); }
    }
    return count;
  };
  it('LO3 200 random walks with the phone\'s functions: the list is what the coach sees, and one Undo is all of before', async () => {
    const [h, m] = [{ steps: 0, second: 0, wrongUndo: 0, wrongList: 0, second_dup: 0 }, { steps: 0, second: 0, wrongUndo: 0, wrongList: 0, second_dup: 0 }];
    for (let seed = 1; seed <= 200; seed += 1) await walk(head, seed, h);
    for (let seed = 1; seed <= 60; seed += 1) await walk(main, seed, m);
    say('walks head', h); say('walks main (60)', m);
    storedCopy = Fixed.storedCopy; const f = { steps: 0, second: 0, wrongUndo: 0, wrongList: 0, second_dup: 0 };
    for (let seed = 1; seed <= 200; seed += 1) await walk(head, seed, f);
    storedCopy = Today.storedCopy; say('walks head, the phone with the new rule in storedCopy', f);
    expect({ wrongList: h.wrongList, second_not_dup: h.second - h.second_dup, wrongUndo_beyond_second: Math.max(0, h.wrongUndo - h.second) }).toEqual({ wrongList: 0, second_not_dup: 0, wrongUndo_beyond_second: 0 });
    expect(m.wrongUndo).toBeGreaterThan(0);
  }, 600_000);

  /** Two workouts alike; the same ops, by the place of each row, on both. */
  const both = async (rows, orders, opsOf) => {
    const [a, b] = [await plan(rows, orders), await plan(rows, orders)];
    const run = async (service, id) => {
      const ids = (await live(id)).map((r) => r.id);
      const res = await send(service, id, opsOf(ids)).then(() => 'saved', (e) => `${e.status ?? ''} ${String(e.message).replace(/[0-9a-f-]{36}/g, 'ID')}`);
      return { res, rows: (await live(id)).map(({ id: _i, workout_plan_id: _p, ...r }) => r), head: (await at(id)).base_revision_index };
    };
    return [await run(main, a), await run(head, b)];
  };
  it('LO4 200 saves of the phone WITHOUT a new exercise, gaps in the numbers too: the same rows and numbers as on main', async () => {
    let saved = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const roll = dice(5000 + seed); const n = 1 + Math.floor(roll() * 7);
      const rows = Array.from({ length: n }, (_, i) => ({ ...DAY[Math.floor(roll() * DAY.length)], weight_lbs: i + 1 }));
      let o = 0; const orders = rows.map(() => (o += 1 + Math.floor(roll() * 4)));
      const acts = Math.floor(roll() * 4) + 1; const s2 = Math.floor(roll() * 1e9);
      const opsOf = (ids) => {
        const list = rows.map((r, i) => ({ key: `r${i}`, rowId: ids[i], exerciseExternalId: r.exercise_external_id, sets: r.sets, repsOrDurationSeconds: r.reps_or_duration_seconds, unit: r.unit, restSeconds: r.rest_seconds, weightLbs: r.weight_lbs, supersetGroupId: r.superset_group_id, notes: r.notes }));
        let page = { meta: { name: 'Lower A', type: 'strength' }, rows: list, removed: [] };
        const p = { rows: () => page.rows, take: (i) => { page = { ...page, removed: [...page.removed, page.rows[i].key], rows: page.rows.filter((_, j) => j !== i) }; }, move: (i, j) => { const r = page.rows.slice(); r.splice(j, 0, ...r.splice(i, 1)); page = { ...page, rows: r }; }, type: (i, more) => { page = { ...page, rows: page.rows.map((r, j) => (j === i ? { ...r, ...more } : r)) }; }, name: (name) => { page = { ...page, meta: { ...page.meta, name } }; } };
        const again = dice(s2); for (let k = 0; k < acts; k += 1) act(p, again, false);
        return diffWorkingCopy({ meta: { name: 'Lower A', type: 'strength' }, rows: list }, page);
      };
      if (!opsOf(rows.map(() => randomUUID())).length) continue;
      const [m, h] = await both(rows, orders, opsOf);
      if (m.res === 'saved') saved += 1;
      expect({ seed, ...h }).toEqual({ seed, ...m });
    }
    say('LO4 saved', saved); expect(saved).toBeGreaterThan(120);
  }, 600_000);
  it('LO5 200 lists of any ops the dto lets through: never the unique index, never a lost or doubled row, the same refusals as on main', async () => {
    let [other, refusedToo] = [0, 0];
    for (let seed = 1; seed <= 200; seed += 1) {
      const roll = dice(9000 + seed); const n = Math.floor(roll() * 6);
      const rows = Array.from({ length: n }, (_, i) => ({ ...DAY[i], notes: `row ${i}` }));
      let o = 0; const orders = rows.map(() => (o += 1 + Math.floor(roll() * 3)));
      const s2 = Math.floor(roll() * 1e9);
      const opsOf = (ids) => {
        const again = dice(s2); const left = [...ids]; const ops = [];
        for (let k = 0; k < 1 + Math.floor(again() * 7); k += 1) {
          const kind = again(); const id = left[Math.floor(again() * left.length)];
          const payload = { exercise_external_id: `x${k}`, order: again() < 0.1 ? 2147483647 : 1 + Math.floor(again() * 8), sets: 1 + k, reps_or_duration_seconds: 5 };
          if (kind < 0.35 || !id) ops.push({ op: 'upsert_exercise', payload });
          else if (kind < 0.6) ops.push({ op: 'upsert_exercise', row_id: id, payload });
          else if (kind < 0.75) { ops.push({ op: 'remove_exercise', row_id: id }); if (again() < 0.9) left.splice(left.indexOf(id), 1); }
          else if (kind < 0.9) ops.push({ op: 'reorder', row_ids: [...left].sort(() => again() - 0.5) });
          else ops.push({ op: 'plan_meta', meta: { name: `N${k}` } });
        }
        return ops;
      };
      const [m, h] = await both(rows, orders, opsOf);
      expect([seed, h.res]).toEqual([seed, m.res]);
      if (m.res !== 'saved') { refusedToo += 1; expect(h.rows).toEqual(m.rows); continue; }
      expect(h.rows.map((r) => r.order)).toEqual(h.rows.map((_, i) => i + 1));
      const bag = (l) => l.map(({ order: _o, ...r }) => JSON.stringify(r)).sort();
      expect(bag(h.rows)).toEqual(bag(m.rows));
      if (JSON.stringify(h.rows) !== JSON.stringify(m.rows)) other += 1;
    }
    say('LO5 other order than main', other, 'refused as on main', refusedToo);
  }, 600_000);

  it('LO6 new rows at equal places, a new one at the place of a row that is not sent, and one behind the end', async () => {
    const add = (name, order) => ({ op: 'upsert_exercise', payload: { exercise_external_id: name, order, sets: 3, reps_or_duration_seconds: 5 } });
    const names = async (id) => (await live(id)).map((r) => r.exercise_external_id).join(' ');
    const id = await plan([SQUAT, BENCH, PLANK]);
    await send(head, id, [add('a', 2), add('b', 2)]);
    expect(await names(id)).toBe('back-squat bench-press a b plank');
    await send(head, id, [add('z', 2147483647)]);
    expect(await names(id)).toBe('back-squat bench-press a b plank z');
    const rows = await live(id);
    await send(head, id, [...rows.map((r) => ({ op: 'remove_exercise', row_id: r.id })), add('two', 2), add('one', 1)]);
    expect(await names(id)).toBe('one two');
  });

  it.each([['place', BreakPlace], ['sort', BreakSort], ['tie', BreakTie]])('LO7 undone alone: %s', async (name, S) => {
    const broken = made(S); const red = [];
    const check = async (what, run) => { try { await run(); } catch { red.push(what); } };
    for (const i of [0, 1, 2, 3, 4, 5]) for (const gaps of [false, true]) await check(`swap ${i}${gaps ? ' gaps' : ''}`, async () => {
      const id = await plan(DAY, gaps ? [2, 5, 9, 40, 41, 1000] : undefined); const p = await phone(broken, id);
      p.swap(i, 'front-squat'); const sent = await p.save(); if (sent.length !== 1) throw new Error('two saves');
    });
    await check('ties', async () => {
      const id = await plan([SQUAT]); const add = (n) => ({ op: 'upsert_exercise', payload: { exercise_external_id: n, order: 1, sets: 3, reps_or_duration_seconds: 5 } });
      await send(broken, id, [add('a'), add('b')]);
      if ((await live(id)).map((r) => r.exercise_external_id).join() !== 'back-squat,a,b') throw new Error('order');
    });
    say('undone', name, red);
    expect(red.length).toBeGreaterThan(0);
  });

  it('LO9 swapped for an exercise that stands further down with the same numbers, no load and no note: main and head', async () => {
    const plain = { ...PLANK, unit: 'reps', reps_or_duration_seconds: 10, rest_seconds: 60 };
    const list = [SQUAT, plain, { ...plain, exercise_external_id: 'push-up', alternative_external_ids: ['bench-dip'] }].map((r) => ({ ...r, sets: 3, reps_or_duration_seconds: 10, rest_seconds: 60 }));
    for (const [name, service] of [['main', main], ['head', head]]) {
      const id = await plan(list); const p = await phone(service, id); p.swap(0, 'push-up');
      const sent = await p.save(); const rows = (await bare(id)).map((r) => [r.exercise_external_id, r.alternative_external_ids]);
      const { base_revision_index: h } = await at(id); await undoTo(service, id, h - 1);
      say('LO9', name, 'saves', sent.length, rows, 'after one Undo', (await bare(id)).map((r) => [r.exercise_external_id, r.weight_lbs, r.alternative_external_ids]));
    }
  });
  it.each([['main', MainBuilder], ['head', WorkoutBuilderService]])('LO8 (%s) a workout deleted or archived while it is being given; a save held for 6 seconds: one client and several', async (which, S) => {
    const builder = new S(prisma, undefined, scope);
    const other = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const A = randomUUID(), B = randomUUID();
    for (const c of [A, B]) await prisma.user.create({ data: { id: c, supabase_id: c, email: `${c}@example.test`, name: 'Live person', role: 'student', coach_id: K } });
    const hold = (id, ms, sql) => other.$transaction(async (tx) => { await tx.$executeRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${id} FOR UPDATE`; await new Promise((r) => setTimeout(r, ms)); if (sql) await sql(tx); }, { timeout: 20_000 });
    const soon = () => new Promise((r) => setTimeout(r, 200));
    const show = (p) => p.then((r) => (r?.summary ? r.summary : 'given'), (e) => `${e?.status ?? e?.code ?? ''} ${String(e.message).split('\n').pop().slice(0, 140)}`);
    const id = await plan(DAY);
    let held = hold(id, 1500, (tx) => tx.workoutPlan.delete({ where: { id } })); await soon();
    say(which, 'deleted meanwhile', await show(builder.assignPlan(K, id, { client_id: A, scheduled_for: '2026-10-15T00:00:00Z' }))); await held;
    const two = await plan(DAY);
    held = hold(two, 5600); await soon();
    say(which, 'several, held 5.6 s', await show(builder.assignPlanToSeveral(K, two, { client_ids: [A, B], scheduled_for: '2026-10-15T00:00:00Z' }))); await held;
    held = hold(two, 5600); await soon();
    say(which, 'one, held 5.6 s', await show(builder.assignPlan(K, two, { client_id: A, scheduled_for: '2026-10-16T00:00:00Z' }))); await held;
    const days = await prisma.clientWorkoutAssignment.findMany({ where: { client_id: { in: [A, B] } }, include: { snapshot: true } });
    expect(days.every((d) => d.snapshot && d.snapshot.exercises_json.length === 6)).toBe(true);
    await other.$disconnect();
  }, 60_000);
});
