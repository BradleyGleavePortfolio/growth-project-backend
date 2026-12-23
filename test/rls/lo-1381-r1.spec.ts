// @ts-nocheck
/** Review seat LO, round 1 of #1381: own live cases. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import * as edits from '../../src/workout-builder/plan-day-edits';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import * as builderFile from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no database');
const say = (s) => process.stdout.write(`LO| ${s}\n`);
const SQUAT = 'seed:legs-001';
const FRONT = 'seed:legs-002';
const PUSH = 'seed:push-003';
const PLANK = 'seed:core-001';
const ROW = 'seed:pull-001';
const W = { [SQUAT]: 'squat', [FRONT]: 'front', [PUSH]: 'push', [PLANK]: 'plank', [ROW]: 'row' };
const word = (r) => `${r.order} ${W[r.exercise_external_id]} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}@${r.weight_lbs}`;

(DB_URL ? describe : describe.skip)('LO round 1', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=10');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new builderFile.WorkoutBuilderService(prisma);
  const none = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, none, none);
  const coach = new PlanDaysService(prisma, builder, { write: async () => undefined });
  const [K, F] = [randomUUID(), randomUUID()];
  const person = async (coach_id, id = randomUUID()) =>
    (await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: coach_id ? 'student' : 'coach', coach_id } })).id;
  const ROWS = [
    { exercise_external_id: SQUAT, order: 0, sets: 3, reps_or_duration_seconds: 10, weight_lbs: 100, unit: 'reps' },
    { exercise_external_id: PUSH, order: 1, sets: 3, reps_or_duration_seconds: 8, weight_lbs: 20, unit: 'reps' },
    { exercise_external_id: PLANK, order: 2, sets: 3, reps_or_duration_seconds: 60, weight_lbs: null, unit: 'seconds' },
  ];
  const given = async (client, when = '2026-12-21T00:00:00Z') => {
    const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Full body A', type: 'strength', exercises: { create: ROWS } } });
    const A = client ?? (await person(K));
    return { A, plan: plan.id, id: (await builder.assignPlan(K, plan.id, { client_id: A, scheduled_for: when })).id };
  };
  const stored = async (id, db = prisma) => {
    const d = await db.clientWorkoutAssignment.findUniqueOrThrow({ where: { id }, include: { snapshot: true, adjustment_proposals: builderFile.ROMAN_APPLIED_PROPOSALS } });
    return { ...d, rows: builderFile.parseAssignmentRows(d.snapshot.exercises_json), edits: edits.readEdits(d.snapshot.coach_edits_json, id), note: d.client_note, roman: builderFile.romanAdjustedSets(d.adjustment_proposals) };
  };
  const save = (id, make, note, by) =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${id} FOR UPDATE`;
      const has = await tx.clientWorkoutAssignment.findUnique({ where: { id } });
      if (!has || has.completed_at) return null;
      const day = await stored(id, tx);
      const said = note === undefined ? day.note : note;
      const out = edits.withNewNumbers(day, make(day.rows), { id: randomUUID(), by, at: new Date().toISOString(), note: said });
      await tx.clientWorkoutAssignment.update({ where: { id }, data: { client_note: said, snapshot: { update: { exercises_json: out.rows, coach_edits_json: out.edits } } } });
      return out.rows.map((r) => r.order);
    });
  const roman = async (A, id, order, sets, why) => {
    await prisma.$transaction(async (tx) => {
      const read = await builder.readAssignmentPrescription(tx, id);
      const before = read.exercises.find((e) => e.order === order).sets;
      const ok = await builder.replaceAssignmentSets(tx, id, { expectedFingerprint: read.fingerprint, sets: new Map([[order, sets]]) });
      if (!ok.ok) throw new Error(ok.reason);
      await tx.workoutAdjustmentProposal.create({ data: { coach_id: K, client_id: A, assignment_id: id, rule_key: `volume-${order}`, rule_version: 1, status: 'approved', severity: 'moderate', signals: {}, proposed_change: {}, base_fingerprint: 'x', roman_text: 'Less', decided_at: new Date(), applied_change: { client_reason: why, exercises: [{ order, sets_before: before, sets_after: sets }] } } });
    });
  };
  const from = (r, over = {}) => { const { order, ...rest } = r; return { ...rest, ...over, from: order }; };
  const sets = (day, ...numbers) => numbers.map((n) => ({ exercise_name: `n${n}`, muscle_group: 'chest', sets_completed: 1, reps_per_set: [8], weight_per_set: [100], plan_assignment_id: day, plan_order: n }));
  const log = (client, exercises) => workouts.createWorkout(client, { date: '2026-12-21', workout_name: 'Full body A', workout_type: 'strength', exercises });
  const finish = (client, id, key = 'key-0001') => builder.completeAssignment(client, id, { idempotency_key: key, post_rpe: 7 });
  const asked = async (workout_id) => {
    const rows = await prisma.exerciseSet.findMany({ where: { workout_id } });
    return Object.fromEntries(rows.map((s) => [s.exercise_name.slice(1), s.plan_order === null ? 'none' : `${s.plan_order} ${s.asked_sets}x${s.asked_count}${s.asked_unit === 'seconds' ? 's' : ''}@${s.asked_weight_lbs}`]));
  };
  /** What the phone shows: the day's exercises with Roman's counts laid over by number. */
  const phone = async (A, id) => {
    const read = await builder.getMyAssignment(A, id);
    const over = new Map(read.roman_adjusted_sets.map((r) => [r.order, r.sets]));
    return { read, rows: read.exercises.map((r) => ({ ...r, sets: over.get(r.order) ?? r.sets })) };
  };
  const week = async (A) => (await coach.readWeek({ id: K, role: 'coach' }, A, '2026-12-21', {})).days;
  const off = (A, ...ids) => prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: ids }));
  const tell = (c) => JSON.stringify(c)?.replaceAll(K, 'K').replaceAll(F, 'F').replaceAll(SQUAT, 'squat').replaceAll(FRONT, 'front').replaceAll(PUSH, 'push').replaceAll(PLANK, 'plank').replaceAll(ROW, 'row');

  beforeAll(async () => { await person(null, K); await person(null, F); });
  afterAll(() => prisma.$disconnect());

  it('numbers: one day, two changes, a swap, a removal, an added one, two counts of Roman, each version finished', async () => {
    const { A, id } = await given();
    await roman(A, id, 0, 2, 'Rest');
    const shown = new Map();
    const look = async (name) => {
      const { read, rows } = await phone(A, id);
      for (const r of rows) shown.set(r.order, { ...r, version: name });
      say(`${name}: ${rows.map(word).join(', ')} | note ${read.client_note} | ${tell(read.coach_changes)}`);
      return rows;
    };
    const a = await look('A');
    expect(await save(id, (rows) => [from(rows[0], { exercise_external_id: FRONT, weight_lbs: 80 }), from(rows[1]), from(rows[2], { reps_or_duration_seconds: 45 })], 'Front squat today', K)).toEqual([3, 4, 5]);
    await roman(A, id, 4, 4, 'More');
    const b = await look('B');
    const added = { ...ROWS[0], exercise_external_id: ROW, sets: 5, from: null };
    delete added.order;
    expect(await save(id, (rows) => [from(rows[2]), from(rows[0]), added], 'No push ups', F)).toEqual([6, 7, 8]);
    const c = await look('C');
    const all = [...a, ...b, ...c].map((r) => r.order);
    expect(all).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const free = await log(A, sets(id, ...all));
    const got = await asked(free.id);
    for (const n of all) {
      const r = shown.get(n);
      const want = `${n} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}@${r.weight_lbs}`;
      say(`number ${n}: version ${r.version}, ${W[r.exercise_external_id]}, shown ${want}, asked ${got[n]}`);
      expect(got[n]).toBe(want);
    }
    await workouts.deleteWorkout(A, free.id);
    const w = await log(A, sets(id, 0, 1, 2));
    await finish(A, id);
    const ends = [['A', a, [0, 1, 2]], ['B', b, [3, 4, 5]], ['C', c, [6, 7, 8]], ['B', b, [0, 4]], ['A', a, [2]]];
    const seen = [];
    for (const [name, rows, numbers] of ends) {
      await workouts.updateWorkout(A, w.id, { exercises: sets(id, ...numbers) });
      const now = await phone(A, id);
      expect(now.rows.map(word)).toEqual(rows.map(word));
      const [day] = await week(A);
      say(`finished, logged ${numbers}: ${now.rows.map(word).join(', ')} | note ${now.read.client_note} | ${tell(now.read.coach_changes)}`);
      say(`  coach: earlier ${day.kept_earlier}, note ${day.note}, ${tell(day.exercises.map((e) => [e.order, e.was, e.added]))}, removed ${tell(day.removed)}`);
      seen.push(now.read.coach_changes);
      expect(day.kept_earlier).toBe(name !== 'C');
      const text = JSON.stringify(now.read);
      expect(text).not.toMatch(/coach_edits_json|change_id|"versions"|"first"/);
    }
    const [toldA, toldB, toldC] = seen;
    expect(toldA).toEqual({ by: null, note_by: null, rows: [{ order: 0, was: { sets: 3 }, reason: 'Rest' }], removed: [] });
    expect(toldB).toEqual({ by: K, note_by: K, removed: [], rows: [
      { order: 3, was: { exercise_external_id: SQUAT, sets: 3, weight_lbs: 100 }, reason: 'Rest' },
      { order: 4, was: { sets: 3 }, reason: 'More' },
      { order: 5, was: { reps_or_duration_seconds: 60 } },
    ] });
    expect(toldC).toEqual({ by: F, note_by: F, removed: [PUSH], rows: [
      { order: 6, was: { reps_or_duration_seconds: 60 } },
      { order: 7, was: { exercise_external_id: SQUAT, sets: 3, weight_lbs: 100 }, reason: 'Rest' },
      { order: 8, added: true },
    ] });
    expect(seen.slice(3)).toEqual([toldB, toldA]);
  });

  it('changed, then taken off: the first version trained, and the newest one trained', async () => {
    for (const trained of [[0, 1, 2], [3, 4, 5]]) {
      const { A, id } = await given();
      await save(id, (rows) => [from(rows[0], { exercise_external_id: FRONT }), from(rows[1]), from(rows[2])], 'Front', K);
      await off(A, id);
      const w = await log(A, sets(id, ...trained));
      await finish(A, id);
      const { rows, read } = await phone(A, id);
      const [day] = await week(A);
      say(`changed and taken off, logged ${trained}: day ${rows.map(word).join(', ')} | asks ${JSON.stringify(await asked(w.id))} | ${tell(read.coach_changes)} | coach earlier ${day.kept_earlier}, was ${tell(day.exercises.map((e) => e.was))}`);
      const { sessions } = await workouts.getExerciseHistory(A, { name: `n${trained[2]}` });
      say(`  history of the plank: ${JSON.stringify(sessions.map((s) => s.unit))}, source_version ${read.snapshot.source_version}`);
    }
  });

  it('one removal of three days, finished in turn, each its own; the plan edited twice after it; a corrected workout keeps its asks', async () => {
    const A = await person(K);
    const days = [];
    for (const n of [21, 22, 23]) days.push(await given(A, `2026-12-${n}T00:00:00Z`));
    await save(days[1].id, (rows) => [from(rows[0], { sets: 9 })], null, K);
    await off(A, ...days.map((d) => d.id));
    for (const d of days) for (const n of [5, 6]) await builder.setExercises(K, d.plan, [{ ...ROWS[1], order: 0, sets: n }]);
    const want = [['0 3x10@100', '1 3x8@20', '2 3x60s@null'], ['3 9x10@100'], ['0 3x10@100', '1 3x8@20', '2 3x60s@null']];
    for (const i of [2, 1, 0]) {
      const numbers = i === 1 ? [3] : [0, 1, 2];
      const w = await log(A, sets(days[i].id, ...numbers));
      expect(Object.values(await asked(w.id))).toEqual(want[i]);
      await finish(A, days[i].id);
      const { rows } = await phone(A, days[i].id);
      expect(rows.map((r) => word(r).replace(/ \w+ /, ' '))).toEqual(want[i]);
      await workouts.updateWorkout(A, w.id, { exercises: sets(days[i].id, ...numbers) });
      expect(Object.values(await asked(w.id))).toEqual(want[i]);
    }
    expect(await prisma.clientWorkoutAssignment.count({ where: { client_id: A } })).toBe(3);
  });

  it('another client on the same plan is not touched by a removal, an edit or a finish', async () => {
    const one = await given();
    const B = await person(K);
    const theirs = (await builder.assignPlan(K, one.plan, { client_id: B, scheduled_for: '2026-12-21T00:00:00Z' })).id;
    await save(theirs, (rows) => rows.map((r) => from(r, { sets: 4 })), null, K);
    const before = await stored(theirs);
    await off(one.A, one.id);
    await builder.setExercises(K, one.plan, [{ ...ROWS[1], order: 0, sets: 9 }]);
    await log(one.A, sets(one.id, 0));
    await finish(one.A, one.id);
    await expect(finish(B, one.id)).rejects.toMatchObject({ status: 403 });
    expect(await stored(theirs)).toEqual(before);
    const w = await log(B, [...sets(one.id, 0), ...sets(theirs, 1, 4)]);
    expect(w.exercises.map((s) => [s.plan_order, s.asked_sets])).toEqual([[null, null], [1, 3], [4, 4]]);
  });

  it('a removal, a workout and a finish at random moments, 25 times: the day is back or stayed, finished, with its asks', async () => {
    const ends = {};
    for (let i = 0; i < 25; i++) {
      const { A, id, plan } = await given();
      const wait = () => new Promise((d) => setTimeout(d, Math.random() * 25));
      const phoneSends = async () => { await wait(); const w = await log(A, sets(id, 0, 1, 2)); await wait(); await finish(A, id); return w; };
      const coachDoes = async () => { await wait(); const out = await off(A, id); await builder.setExercises(K, plan, [{ ...ROWS[1], order: 0, sets: 9 }]); return out; };
      const [w, out] = await Promise.all([phoneSends(), coachDoes()]);
      const day = await stored(id);
      expect(day.completed_at).not.toBeNull();
      expect(day.rows.map(word)).toEqual(['0 squat 3x10@100', '1 push 3x8@20', '2 plank 3x60s@null']);
      expect(Object.values(await asked(w.id))).toEqual(['0 3x10@100', '1 3x8@20', '2 3x60s@null']);
      ends[JSON.stringify(out)] = (ends[JSON.stringify(out)] ?? 0) + 1;
    }
    say(`random removal: ${JSON.stringify(ends)}`);
  }, 60_000);

  it('a change, a workout and a finish at random moments, 25 times: the day and its asks are those that were trained', async () => {
    const ends = {};
    for (let i = 0; i < 25; i++) {
      const { A, id } = await given();
      const wait = () => new Promise((d) => setTimeout(d, Math.random() * 25));
      const phoneSends = async () => { await wait(); const w = await log(A, sets(id, 0, 1, 2)); await wait(); await finish(A, id); return w; };
      const coachDoes = async () => { await wait(); return save(id, (rows) => [from(rows[2]), from(rows[0], { exercise_external_id: FRONT })], 'Changed', K); };
      const [w, out] = await Promise.all([phoneSends(), coachDoes()]);
      const { rows, read } = await phone(A, id);
      expect(rows.map(word)).toEqual(['0 squat 3x10@100', '1 push 3x8@20', '2 plank 3x60s@null']);
      expect([read.client_note, read.coach_changes]).toEqual([null, null]);
      expect(Object.values(await asked(w.id))).toEqual(['0 3x10@100', '1 3x8@20', '2 3x60s@null']);
      ends[out ? 'saved' : 'too late'] = (ends[out ? 'saved' : 'too late'] ?? 0) + 1;
    }
    say(`random change: ${JSON.stringify(ends)}`);
  }, 60_000);

  it('numbers after a removal: changed twice, taken off, each version trained', async () => {
    for (const trained of [[0, 1, 2], [3, 4, 5], [6, 7], [0, 7]]) {
      const { A, id } = await given();
      await save(id, (rows) => [from(rows[0], { exercise_external_id: FRONT }), from(rows[1]), from(rows[2])], 'Front', K);
      await save(id, (rows) => [from(rows[2]), from(rows[0])], 'Two', F);
      await off(A, id);
      const w = await log(A, sets(id, ...trained));
      await finish(A, id);
      const { rows, read } = await phone(A, id);
      say(`changed twice and taken off, logged ${trained}: day ${rows.map(word).join(', ')} | asks ${JSON.stringify(await asked(w.id))} | note ${read.client_note}`);
    }
  });

  it('a client who skipped the day, trained it later and moved it: finished, the version trained, on its day', async () => {
    const { A, id } = await given();
    await save(id, (rows) => rows.map((r) => from(r, { sets: 5 })), 'Five', K);
    await prisma.clientWorkoutAssignment.update({ where: { id }, data: { skipped_at: new Date() } });
    await log(A, sets(id, 0));
    await finish(A, id);
    const { rows, read } = await phone(A, id);
    expect([rows.map(word)[0], read.skipped_at, read.client_note]).toEqual(['0 squat 3x10@100', null, null]);
  });

  it('a finish of the first version twenty times at once: one put back, nothing written twice', async () => {
    const { A, id } = await given();
    await save(id, (rows) => rows.map((r) => from(r, { sets: 5 })), 'Five', K);
    await log(A, sets(id, 0, 1));
    const done = await Promise.allSettled(Array.from({ length: 20 }, () => finish(A, id)));
    say(`20 finishes at once: ${done.filter((d) => d.status === 'fulfilled').length} answered`);
    await finish(A, id);
    const day = await stored(id);
    expect([day.rows.map(word)[0], day.edits.versions.length, day.edits.kept_earlier]).toEqual(['0 squat 3x10@100', 2, true]);
  });

  it('the order of the numbers in the sets, half before and half after the change, over two workouts', async () => {
    const { A, id } = await given();
    const first = await log(A, sets(id, 0));
    await save(id, (rows) => [from(rows[1], { sets: 4 }), from(rows[2])], 'Later', K);
    const second = await log(A, sets(id, 3, 4));
    await finish(A, id);
    const { rows, read } = await phone(A, id);
    say(`half and half: ${rows.map(word).join(', ')} | asks ${JSON.stringify([await asked(first.id), await asked(second.id)])} | ${tell(read.coach_changes)}`);
    expect(rows.map((r) => r.order)).toEqual([3, 4]);
    await workouts.deleteWorkout(A, second.id);
    await finish(A, id);
    say(`the second workout deleted, finish sent again: ${(await phone(A, id)).rows.map(word).join(', ')}`);
  });

  it('who made a version that is kept, after more changes than are kept', async () => {
    const { A, id } = await given();
    for (let n = 1; n <= 31; n++) await save(id, (rows) => rows.map((r) => from(r, { sets: n })), null, n === 2 ? F : K);
    const { versions } = (await stored(id)).edits;
    const second = versions[1].rows.map((r) => r.order);
    say(`versions ${versions.length}, the second has numbers ${second}, sets ${versions[1].rows[0].sets}`);
    await log(A, sets(id, ...second));
    await finish(A, id);
    say(`by of version ${versions[1].rows[0].sets} (made by F): ${tell((await phone(A, id)).read.coach_changes)}`);
  }, 60_000);

  it('200 single workouts of 12 exercises taken off at once: how big the audit row is, how long the way back takes', async () => {
    const A = await person(K);
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ROWS[i % 3], order: i, notes: 'Private '.repeat(40) }));
    const { id: plan } = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Long', type: 'strength', exercises: { create: many } } });
    const plans = Array.from({ length: 200 }, (_, i) => ({ id: plan, week_index: Math.floor(i / 7), day_index: i % 7, client_note: 'Private note' }));
    const days = await prisma.$transaction((tx) => builder.writePlanAssignmentsInTx(tx, K, A, plans, '2026-12-21T00:00:00Z'), { timeout: 60_000 });
    let t = Date.now();
    await off(A, ...days.map((d) => d.id));
    const took = Date.now() - t;
    const [{ metadata }] = await prisma.auditLog.findMany({ where: { target_user_id: A, action: 'coach.planned_workouts_removed' } });
    const text = JSON.stringify(metadata);
    expect(text).not.toContain('Private');
    t = Date.now();
    const w = await log(A, sets(days[150].id, 0, 1, 2));
    const saved = Date.now() - t;
    t = Date.now();
    await finish(A, days[150].id);
    say(`200 taken off: ${took} ms, audit row ${text.length} characters, the workout ${saved} ms, the finish ${Date.now() - t} ms`);
    const { read } = await phone(A, days[150].id);
    say(`  the day's own note after it came back: ${read.client_note}; exercise note kept: ${String(read.exercises[0].notes).startsWith('Private')}`);
    expect(w.exercises.map((x) => x.asked_unit)).toEqual(['reps', 'reps', 'seconds']);
  }, 60_000);

  it('how long the reads take: 60 changed days of 12 exercises with 30 versions each', async () => {
    const A = await person(K);
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ROWS[i % 3], order: i, notes: 'x'.repeat(300) }));
    const { id: plan } = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Long', type: 'strength', exercises: { create: many } } });
    const { id } = await builder.assignPlan(K, plan, { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' });
    const day = await stored(id);
    let d = { ...day };
    for (let n = 1; n <= 30; n++) d = { ...d, ...edits.withNewNumbers(d, d.rows.map((r) => from(r, { sets: n })), { id: randomUUID(), by: K, at: 'x', note: null }) };
    for (let n = 0; n < 60; n++) {
      const { id: one } = await builder.assignPlan(K, plan, { client_id: A, scheduled_for: `2026-11-${String((n % 28) + 1).padStart(2, '0')}T00:00:00Z` });
      await prisma.clientWorkoutAssignmentSnapshot.update({ where: { assignment_id: one }, data: { exercises_json: d.rows, coach_edits_json: d.edits } });
    }
    const t = Date.now();
    const { items } = await builder.listMyAssignments(A, { limit: 100 });
    say(`list of ${items.length} days: ${Date.now() - t} ms, answer ${JSON.stringify(items).length} characters, column ${JSON.stringify(d.edits).length} each`);
  }, 60_000);
});
