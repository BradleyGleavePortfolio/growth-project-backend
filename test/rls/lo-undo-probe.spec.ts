// @ts-nocheck
/**
 * Review probe (LO lens, PLAN-DAYS-UNDO-BE): never merged. A: random changes sent through the real service over an
 * in-memory table and taken back. B: the save against the one it stands on. C: a coach's evening on the live database.
 * D: lines undone one at a time. Fictional people.
 */
import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { AuditService } from '../../src/audit/audit.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutService } from '../../src/workout/workout.service';
import * as lib from '../../src/workout-builder/plan-day-edits';
import * as later from '../../src/workout-builder/plan-day-later';
import { parseAssignmentRows } from '../../src/workout-builder/plan-exercise-fields';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import * as notice from '../../src/workout-builder/workout-change-notice';
import {
  romanAdjustedSets,
  WorkoutBuilderService,
} from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import * as old from './lo-old-plan-day-later';

const say = (...what: unknown[]) =>
  fs.writeSync(
    2,
    `LO|${what.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))).join('|')}\n`,
  );
const DB_URL = liveTestDatabaseUrl({ required: true });
const KIM = randomUUID();
const caller = { id: KIM, role: 'coach' };
const none = { ip: null, userAgent: null };
const plainOf = (x: unknown) => JSON.parse(JSON.stringify(x));
const same = (a: unknown, b: unknown) => isDeepStrictEqual(plainOf(a), plainOf(b));

function dice(seed: number) {
  let s = seed >>> 0;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (...all: any[]) => all[Math.floor(r() * all.length)];
  return { r, pick };
}
const NAMES = ['squat', 'back-squat', 'seed:legs-001', 'seed:legs-002', 'seed:push-003', 'plank', 'my-own-move'];
const KG = 2.2046226218487757;

/** What the coach and the client read of a stored day, without its numbers. */
const view = (d: any) => {
  const rows = parseAssignmentRows(d.snapshot.exercises_json);
  const edits = lib.readEdits(d.snapshot.coach_edits_json, d.id);
  const roman = romanAdjustedSets(d.adjustment_proposals);
  const at = new Map(rows.map((r, i) => [r.order, i]));
  const { rows: marks, removed } = lib.changesOf(rows, edits, roman);
  const told = lib.coachChanges(rows, edits, roman);
  return plainOf({
    rows: rows.map(({ order: _o, ...r }) => r),
    ...{ note: d.client_note, note_by: edits?.note_by ?? null, marks, removed },
    kept: edits?.kept_earlier ?? false,
    told: told && {
      ...{ note_by: told.note_by, removed: told.removed },
      rows: told.rows.map((r) => ({ ...r, order: at.get(r.order) })),
    },
  });
};
const numbers = (d: any) => parseAssignmentRows(d.snapshot.exercises_json).map((r) => r.order);

function random({ r, pick }: any) {
  const weight = () =>
    pick(null, null, 0, 45, 95.5, 135, (20 + Math.floor(r() * 90)) * KG, 1 / 3 + Math.floor(r() * 200));
  const count = () => pick(1, 5, 8, 10, 12, 15);
  const row = (order: number) => ({
    ...{ exercise_external_id: pick(...NAMES), order, sets: pick(1, 2, 3, 4, 5) },
    ...{ reps_or_duration_seconds: count(), unit: pick('reps', 'reps', 'reps', 'seconds') },
    ...{ weight_lbs: weight(), rest_seconds: pick(null, 0, 60, 90), superset_group_id: null },
    ...{ notes: pick(null, null, 'Slow', ' Slow ', ''), alternative_external_ids: pick([], ['choice']) },
  });
  const day = () => {
    let at = pick(0, 1);
    const rows = Array.from({ length: pick(1, 2, 3, 4, 5, 6) }, () => {
      const one = row(at);
      at += pick(1, 1, 1, 2);
      return one;
    });
    if (r() < 0.5) {
      const from = Math.floor(r() * rows.length);
      for (let i = from; i < Math.min(rows.length, from + pick(1, 2, 3)); i++)
        rows[i].superset_group_id = 'g';
    }
    return rows;
  };
  /** The same day with other loads. */
  const like = (rows: any[]) =>
    rows.map((one) => ({
      ...one,
      ...(r() < 0.5 && one.weight_lbs ? { weight_lbs: one.weight_lbs * pick(0.6, 1.1) } : {}),
      ...(r() < 0.2 ? { sets: pick(1, 2, 3) } : {}),
    }));
  const fields = () => ({
    ...(r() < 0.3 ? { sets: pick(1, 2, 3, 4, 5, 6) } : {}),
    ...(r() < 0.2 ? { reps_or_duration_seconds: count() } : {}),
    ...(r() < 0.1 ? { unit: pick('reps', 'seconds') } : {}),
    ...(r() < 0.2 ? { weight_lbs: weight() } : {}),
    ...(r() < 0.1 ? { rest_seconds: pick(null, 30, 90) } : {}),
    ...(r() < 0.1 ? { notes: pick(null, 'Deep', 'Slow') } : {}),
  });
  const added = () => {
    const { order: _o, superset_group_id: _g, alternative_external_ids: _a, ...one } = row(0);
    return { ...one, notes: one.notes?.trim() || null };
  };
  /** A request of the coach on these rows. */
  const list = (rows: any[]) => {
    let all: any[] = rows.flatMap((one) => {
      if (r() < 0.12) return [];
      const swap = r() < 0.2 ? { exercise_external_id: pick(...NAMES) } : {};
      return [{ from: one.order, ...swap, ...fields() }];
    });
    if (r() < 0.15) all.sort(() => r() - 0.5);
    for (let n = pick(0, 0, 0, 1, 1, 2); n > 0; n--)
      all.splice(Math.floor(r() * (all.length + 1)), 0, added());
    if (r() < 0.1 && all.length > 0) {
      // Taken off and added again.
      const at = Math.floor(r() * all.length);
      const one = rows.find((x) => x.order === all[at].from);
      if (one) all[at] = { ...added(), exercise_external_id: one.exercise_external_id };
    }
    if (all.length === 0) all = [added()];
    return all;
  };
  return { day, like, list, added };
}

describe('LO probe', () => {
  it('A: random changes taken back, through the real service over an in-memory table', async () => {
    const heard = jest.spyOn(notice, 'tellWorkoutChange').mockImplementation(async () => undefined);
    const tally: Record<string, number> = {};
    const bad: Record<string, unknown[]> = {};
    const add = (what: string, n = 1) => (tally[what] = (tally[what] ?? 0) + n);
    const wrong = (what: string, how: unknown) => {
      add(`WRONG ${what}`);
      (bad[what] ??= []).length < 2 && bad[what].push(how);
    };
    const started = Date.now();
    for (let seed = 1; tally.changes === undefined || tally.changes < 5200; seed++) {
      if (Date.now() - started > 330_000) break;
      const d = dice(seed * 7919);
      const { r, pick } = d;
      const make = random(d);
      heard.mockClear();
      const days = new Map<string, any>();
      const first = make.day();
      const kinds = [first, structuredClone(first), make.like(first), make.like(first), make.day(), make.day()];
      const ids = kinds.map(() => randomUUID());
      const used = new Map<string, Set<number>>();
      kinds.forEach((rows, i) => {
        days.set(ids[i], {
          ...{ id: ids[i], scheduled_for: new Date(Date.UTC(2026, 9, 14 + 7 * i)) },
          ...{ completed_at: null, skipped_at: null, workout_plan_id: 'p', adjustment_proposals: [] },
          client_note: pick(null, null, 'From the plan', ' With a space '),
          snapshot: { plan_name: 'A', plan_type: 'strength', exercises_json: rows, coach_edits_json: null },
          workout_plan: { name: 'A', type: 'strength', week_index: null, day_index: null, program: null, exercises: [] },
        });
        used.set(ids[i], new Set(rows.map((x) => x.order)));
      });
      let audits = 0;
      const db: any = {
        $transaction: async (work: any) => {
          const before = structuredClone([...days]);
          try {
            return await work(db);
          } catch (e) {
            for (const [id, day] of before) days.set(id, day);
            throw e;
          }
        },
        $queryRaw: async (sql: any, ...values: any[]) => {
          if (sql.join('?').includes('FOR UPDATE')) return [];
          for (const w of JSON.parse(values[0])) {
            const copy = days.get(w.id).snapshot;
            copy.coach_edits_json = w.edits;
            if (w.rows) copy.exercises_json = w.rows;
          }
          return [structuredClone(days.get(values[1]).snapshot)];
        },
        clientWorkoutAssignment: {
          findMany: async ({ where }: any) =>
            structuredClone([...days.values()].filter((x) => where.id.in.includes(x.id)).reverse()),
          update: async ({ where, data }: any) => Object.assign(days.get(where.id), data),
        },
      };
      const plan: any = new PlanDaysService(
        db,
        { assertCanAccessClient: async () => undefined } as any,
        { writeTx: async () => void (audits += 1) } as any,
        {} as any,
      );
      plan.zoneOf = async () => 'UTC';
      const bytes = (id: string) => JSON.stringify(days.get(id));
      const rowsOf = (id: string) => parseAssignmentRows(days.get(id).snapshot.exercises_json);
      const version = (id: string) => lib.versionText(rowsOf(id), days.get(id).client_note);
      const save = (id: string, body: any, key = randomUUID()) =>
        plan.saveDay(caller, 'ana', id, { version: version(id), ...body }, key, none);
      const undo = (change_id: string, all: string[], key: string) =>
        plan.undo(caller, 'ana', { change_id, ids: all }, key, none);
      const fresh = (id: string, before: number[], what: string) => {
        const now = numbers(days.get(id));
        if (same(now, before)) return;
        if (now.some((n) => used.get(id)!.has(n))) wrong('number used twice', [seed, what]);
        now.forEach((n) => used.get(id)!.add(n));
      };

      for (let round = 0; round < 8; round++) {
        // Roman, now and then, before the coach.
        if (r() < 0.25) {
          const day = days.get(pick(...ids));
          const one = pick(...day.snapshot.exercises_json);
          const sets_after = one.sets + 1;
          day.adjustment_proposals.push({
            applied_change: {
              client_reason: 'Rest',
              exercises: [{ order: one.order, sets_before: one.sets, sets_after }],
            },
            decided_at: new Date(Date.now() + audits),
          });
          one.sets = sets_after;
        }
        const before = new Map(ids.map((id) => [id, structuredClone(days.get(id))]));
        const mode = r();
        const body = {
          ...(mode < 0.88 ? { exercises: make.list(rowsOf(ids[0])) } : {}),
          ...(mode < 0.3 || mode >= 0.88 ? { note: pick('Easy', `Hard ${round}`, null) } : {}),
          also: ids.slice(1),
        };
        const key = randomUUID();
        const out = await save(ids[0], body, key);
        if (out.changed.length === 0) {
          add('saves that changed nothing');
          continue;
        }
        add('changes');
        add('days changed', out.changed.length);
        const after = new Map(ids.map((id) => [id, structuredClone(days.get(id))]));
        for (const id of ids) {
          fresh(id, numbers(before.get(id)), 'save');
          if (!out.changed.includes(id) && !same(before.get(id), after.get(id))) wrong('a day of stayed was written', seed);
        }
        // What happens in between.
        const touched = new Set<string>();
        for (const id of out.changed) {
          if (r() > 0.25) continue;
          const day = days.get(id);
          const kind = pick('saved', 'note', 'note alone saved', 'roman', 'done', 'left out');
          if (kind === 'saved') {
            const rows = rowsOf(id);
            await save(id, { exercises: rows.map((x, i) => ({ from: x.order, ...(i ? {} : { sets: x.sets + 1 }) })) });
            fresh(id, numbers(after.get(id)), 'in between');
          }
          if (kind === 'note alone saved') await save(id, { note: `Other ${randomUUID()}` });
          if (kind === 'note') day.client_note = `Else ${round}`;
          if (kind === 'roman') day.snapshot.exercises_json[0].sets += 7;
          if (kind === 'done') day.completed_at = new Date();
          if (kind === 'left out') day.skipped_at = new Date();
          touched.add(id);
          add(`in between: ${kind}`);
        }
        const asked = [...ids, randomUUID()].sort(() => r() - 0.5);
        const stands = new Map(ids.map((id) => [id, bytes(id)]));
        const own = randomUUID();
        const [rowsBefore, calls] = [audits, heard.mock.calls.length];
        const answer = await undo(key, asked, own);
        const should = asked.filter((id) => out.changed.includes(id) && !touched.has(id));
        if (!same(answer, { back: should, stayed: asked.filter((id) => !should.includes(id)) }))
          wrong('the lists', [seed, round, answer.back.length, should.length]);
        if (audits - rowsBefore !== (should.length ? 1 : 0)) wrong('audit rows', seed);
        const news = new Map<string, string>();
        for (const id of ids) {
          if (!should.includes(id)) {
            add('days that stayed');
            if (bytes(id) !== stands.get(id)) wrong('a day that stayed was written', seed);
            continue;
          }
          add('days taken back');
          const [was, now] = [before.get(id), days.get(id)];
          const [a, b] = [view(was), view(now)];
          for (const part of ['rows', 'note', 'note_by', 'marks', 'removed', 'kept'])
            if (!same(a[part], b[part])) wrong(`differs: ${part}`, [seed, round, a[part], b[part]]);
          if (!same(a.told, b.told)) {
            // A day no coach had changed says nothing of Roman's count in this part; once there is a column it does.
            const roman = was.snapshot.coach_edits_json === null && was.adjustment_proposals.length > 0;
            if (roman) add('told of a count of Roman beside it, was in roman_adjusted_sets alone');
            else wrong('differs: what the client is told', [seed, round, a.told, b.told]);
          }
          if (lib.dayText(rowsOf(id), now.client_note) !== lib.dayText(parseAssignmentRows(was.snapshot.exercises_json), was.client_note))
            wrong('the notice would call it another day', seed);
          fresh(id, numbers(after.get(id)), 'undo');
          const { versions } = now.snapshot.coach_edits_json;
          const known = new Set([...versions.flatMap((v: any) => v.rows), ...rowsOf(id)].map((x: any) => x.order));
          if ([was, after.get(id)].some((x) => numbers(x).some((n) => !known.has(n)))) wrong('a trained number is lost', seed);
          const left = after.get(id);
          const text = lib.dayText(parseAssignmentRows(left.snapshot.exercises_json), left.client_note);
          if (text !== lib.dayText(rowsOf(id), now.client_note)) news.set(id, text);
        }
        const told = heard.mock.calls.slice(calls).map((c) => c[2].was);
        if (news.size === 0 ? told.length !== 0 : told.length !== 1 || !same([...told[0]].sort(), [...news].sort()))
          wrong('handed to the notice', [seed, news.size, told.length]);
        // The same key again; and another key.
        const all = ids.map(bytes);
        const [n, m] = [audits, heard.mock.calls.length];
        if (!same(await undo(key, asked, own), answer)) wrong('the same key again', seed);
        if ((await undo(key, asked, randomUUID())).back.length) wrong('another key', seed);
        if (!same(all, ids.map(bytes)) || audits !== n || heard.mock.calls.length !== m) wrong('a repeat wrote', seed);
        for (const id of ids) Object.assign(days.get(id), { completed_at: null, skipped_at: null });
        // An undo is a change itself.
        if (r() < 0.4 && should.length) {
          const stood = new Map(ids.map((id) => [id, numbers(days.get(id))]));
          const redo = await undo(own, asked, randomUUID());
          if (!same(redo.back, should)) wrong('undo of the undo: lists', seed);
          for (const id of should) {
            const [a, b] = [view(after.get(id)), view(days.get(id))];
            for (const part of ['rows', 'note', 'note_by', 'marks', 'removed', 'kept', 'told'])
              if (!same(a[part], b[part])) wrong(`undo of the undo: ${part}`, [seed, a[part], b[part]]);
            const noteAlone = !days.get(id).snapshot.coach_edits_json.last.exercises;
            const kept = same(numbers(days.get(id)), stood.get(id));
            if (kept !== noteAlone) wrong('redo: numbers kept, but for a note alone', seed);
            if (kept) add('of these a note alone, with its numbers kept');
            fresh(id, stood.get(id)!, 'redo');
            add('days with the change again');
          }
        }
        const deep = Math.max(...ids.map((id) => days.get(id).snapshot.coach_edits_json?.versions.length ?? 0));
        tally['most versions on a day'] = Math.max(tally['most versions on a day'] ?? 0, deep);
      }
    }
    heard.mockRestore();
    say('A', `${Math.round((Date.now() - started) / 1000)} s`, tally);
    for (const [what, how] of Object.entries(bad)) say('A', 'WRONG', what, how);
    expect(Object.keys(bad)).toEqual([]);
    expect(tally.changes).toBeGreaterThanOrEqual(5000);
  }, 420_000);

  it('B: a save with later days against the one of #1423', () => {
    const tally: Record<string, number> = {};
    const add = (what: string) => (tally[what] = (tally[what] ?? 0) + 1);
    const odd: unknown[] = [];
    for (let seed = 1; seed <= 6000; seed++) {
      const d = dice(seed * 104729);
      const make = random(d);
      const here = make.day();
      const sent = make.list(here);
      const list = lib.placedRows(here, sent)!;
      const keys = (all: any[]) => all.map((x) => lib.keyOf(x.exercise_external_id));
      const times = (all: string[], key: string) => all.filter((k) => k === key).length;
      const off = here.filter((x) => !list.some((l) => l.from === x.order));
      const news = [...new Set(keys(list.filter((l) => l.from === null)))].flatMap((key) => {
        const n = times(keys(list.filter((l) => l.from === null)), key) - times(keys(off), key);
        return n > 0 ? [[key, n] as const] : [];
      });
      for (const there of [structuredClone(here), make.like(here), make.day(), make.day()]) {
        const [a, b] = [old.changeFor(here, list)(there), later.changeFor(here, list)(there, null)];
        add('later days');
        if (same(a, b)) add('the same as before');
        else if (news.length) add('another one: an exercise is added in this save');
        else if (b === null && lib.dayText(there, null) === lib.dayText(a as any, null)) add('another one: reads the same, stays now');
        else odd.push([seed, a, b]);
        // The added ones, counted anew from the sentence of the decision.
        const out = b ?? there.map((x) => ({ ...x, from: x.order }));
        for (const [key, n] of news) {
          const came = times(keys(out.filter((x: any) => x.from === null)), key);
          const base = times(keys(out.filter((x: any) => x.from !== null)), key);
          const had = times(keys(here), key);
          const may = times(keys(list), key) + (had ? Math.max(0, times(keys(there), key) - had) : 0);
          add('added kinds looked at');
          if (came !== Math.min(n, Math.max(0, may - base))) odd.push(['count', seed, key, n, came, base, may]);
        }
      }
    }
    say('B', tally, `odd ${odd.length}`, odd.slice(0, 2));
    expect(odd.length).toBe(0);
  }, 200_000);

  describe('C: a coach on a Sunday evening, live', () => {
    const prisma = new PrismaService({
      datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
    });
    const scope = new SubCoachScopeService(prisma);
    const audit = new AuditService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope);
    const expo = jest.fn(async (all: unknown[]) => all.map((_m, i) => ({ status: 'ok', id: `t${i}` })));
    const outbox = new PushDeliveryService(prisma, { send: expo } as any);
    outbox.autoDrain = false;
    const notifications = new NotificationsService(prisma, undefined, undefined, outbox);
    const plan: any = Reflect.construct(PlanDaysService, [prisma, builder, audit, notifications]);
    const DAY = 86_400_000;
    const today = Date.parse(new Date().toISOString().slice(0, 10));
    const monday = today + ((8 - new Date(today).getUTCDay()) % 7 || 7) * DAY;
    const pause = (ms = 300) => new Promise((next) => setTimeout(next, ms));

    const person = async (coach_id: string | null, id = randomUUID()) => {
      const role = coach_id ? 'student' : 'coach';
      const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
      await prisma.user.create({ data: { ...own, role, coach_id, expo_push_token: `ExponentPushToken[${id}]` } as any });
      return id;
    };
    const ex = (order: number, id: string, over: object = {}) => ({
      ...{ exercise_external_id: id, order, sets: 3, reps_or_duration_seconds: 10, unit: 'reps' },
      ...{ rest_seconds: 90, ...over },
    });
    const planned = async (client: string, rows: any[], at: number, note: string | null = null) => {
      const data = { coach_id: KIM, name: 'Full body A', type: 'strength', exercises: { create: rows } };
      const { id } = await prisma.workoutPlan.create({ data } as any);
      const when = { client_id: client, scheduled_for: new Date(at).toISOString() };
      const day = (await builder.assignPlan(KIM, id, when as any)).id;
      if (note) await prisma.clientWorkoutAssignment.update({ where: { id: day }, data: { client_note: note } });
      return day;
    };
    const tuesday = (w: number) => [
      ex(1, w % 2 ? 'back-squat' : 'seed:legs-001', { sets: 4, reps_or_duration_seconds: 9 - w, weight_lbs: (60 + 2.5 * w) * KG, notes: 'Slow down', alternative_external_ids: ['seed:push-003'] }),
      ex(2, 'seed:push-003', { superset_group_id: 'g', weight_lbs: 0 }),
      ex(4, 'my-own-move', { superset_group_id: 'g' }),
      ex(5, 'plank', { unit: 'seconds', reps_or_duration_seconds: 30 }),
    ];
    /** Six weeks: Tuesdays with squats, Fridays without. */
    const sixWeeks = async () => {
      const client = await person(KIM);
      const [tue, fri]: string[][] = [[], []];
      for (let w = 0; w < 6; w++) {
        tue.push(await planned(client, tuesday(w), monday + (7 * w + 1) * DAY, w === 0 ? 'From the plan' : null));
        fri.push(await planned(client, [ex(1, 'plank', { unit: 'seconds' }), ex(2, 'my-own-move')], monday + (7 * w + 4) * DAY));
      }
      return { client, tue, fri, all: [...tue, ...fri] };
    };
    const coachDay = async (client: string, id: string) => {
      const { scheduled_for } = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } });
      const { days } = await plan.readWeek(caller, client, scheduled_for.toISOString().slice(0, 10), none);
      return days.find((d: any) => d.id === id);
    };
    const coachDayAs = async (who: string, client: string, id: string) => {
      const { scheduled_for } = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } });
      const { days } = await plan.readWeek({ id: who, role: 'coach' }, client, scheduled_for.toISOString().slice(0, 10), none);
      return days.find((d: any) => d.id === id);
    };
    /** Coach and client, each through the read of the own app. */
    const reads = async (client: string, id: string) => {
      const [day, mine]: any[] = [await coachDay(client, id), await builder.getMyAssignment(client, id)];
      const { version: _v, exercises, ...rest } = day;
      const bare = (rows: any[]) => rows.map(({ order: _o, id: _i, ...r }) => r);
      const told = mine.coach_changes && {
        ...mine.coach_changes,
        rows: mine.coach_changes.rows.map((x: any) => ({ ...x, order: mine.exercises.findIndex((e: any) => e.order === x.order) })),
      };
      return plainOf({ coach: { ...rest, rows: bare(exercises) }, client: { note: mine.client_note, rows: bare(mine.exercises), told } });
    };
    const allReads = async (client: string, ids: string[]) => {
      const out: any = {};
      for (const id of ids) out[id] = await reads(client, id);
      return out;
    };
    const bytes = async (client: string, only?: string[]) => {
      const where = { client_id: client, ...(only ? { id: { in: only } } : {}) };
      return JSON.stringify(await prisma.clientWorkoutAssignment.findMany({ where, include: { snapshot: true }, orderBy: { id: 'asc' } }));
    };
    const audited = (client: string) => prisma.auditLog.count({ where: { action: 'coach.plan_day_changed', target_user_id: client } });
    const save = async (client: string, id: string, make: (day: any) => object, key = randomUUID()) => {
      const day = await coachDay(client, id);
      return plan.saveDay(caller, client, id, { version: day.version, ...make(day) }, key, none);
    };
    const swap = (over: object = {}) => (day: any) => ({
      exercises: day.exercises.map((e: any, i: number) => ({ from: e.order, ...(i ? {} : { exercise_external_id: 'seed:legs-002', weight_lbs: 40 * KG, ...over }) })),
    });
    const sets = (n: number) => (day: any) => ({
      exercises: day.exercises.map((e: any, i: number) => ({ from: e.order, ...(i ? {} : { sets: n }) })),
    });
    const undo = (client: string, change_id: string, ids: string[], key = randomUUID()) =>
      plan.undo(caller, client, { change_id, ids }, key, none);
    const trained = (client: string, plan_assignment_id: string, plan_order: number) => {
      const nobody: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
      const set = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, plan_order };
      const exercises = [{ ...set, reps_per_set: [8], weight_per_set: [0], plan_assignment_id }];
      return new WorkoutService(prisma, nobody, nobody).createWorkout(client, { workout_name: 'Day', workout_type: 'strength', exercises } as any);
    };
    const finish = (client: string, id: string) => builder.completeAssignment(client, id, { idempotency_key: randomUUID() } as any);
    const named = (list: string[], tue: string[]) => list.map((id) => `w${tue.indexOf(id) + 1}`).join(' ');

    beforeAll(() => person(null, KIM));
    afterAll(async () => {
      await pause(500);
      await prisma.$disconnect();
    });

    it('C1 back at once, a deload week typed by hand before it, the answer lost on the way', async () => {
      const { client, tue, all } = await sixWeeks();
      // Week 4 is a deload the coach typed by hand.
      await save(client, tue[3], (d) => ({ exercises: d.exercises.map((e: any, i: number) => ({ from: e.order, sets: 2, ...(i ? {} : { weight_lbs: 32.5 * KG }) })), note: 'Deload' }));
      const before = await allReads(client, all);
      const out = await save(client, tue[0], (d) => ({ ...swap({ notes: 'Easy on the knee' })(d), note: 'New start', also: tue.slice(1) }));
      const between = await allReads(client, all);
      say('C1', 'changed', named(out.changed, tue), 'stayed', named(out.stayed, tue), 'first exercise now', tue.map((id) => between[id].client.rows[0].exercise_external_id).join(' '));
      const key = randomUUID();
      // Audit row refused: nothing may be half back.
      const held = await bytes(client);
      const spy = jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
      await expect(undo(client, out.change_id, all, key)).rejects.toThrow('full');
      spy.mockRestore();
      const whole = (await bytes(client)) === held;
      const answer = await undo(client, out.change_id, all, key);
      const now = await allReads(client, all);
      const differs = all.filter((id) => !same(before[id], now[id]));
      say('C1', 'nothing half back after a failure', whole, 'back', named(answer.back, tue), 'stayed', answer.stayed.length, 'days that read otherwise than before', differs.length);
      for (const id of differs.slice(0, 2)) say('C1', 'DIFFERS', named([id], tue), before[id], now[id]);
      const [stored, rows] = [await bytes(client), await audited(client)];
      const again = await undo(client, out.change_id, all, key);
      const late = await undo(client, out.change_id, all);
      say('C1', 'same key again: same lists', same(again, answer), 'new key: back', late.back.length, 'written', stored !== (await bytes(client)) || rows !== (await audited(client)));
      expect([whole, differs, answer.back, same(again, answer), late.back]).toEqual([true, [], tue, true, []]);
      expect(await bytes(client)).toBe(stored);
    }, 120_000);

    it('C2 done, saved again, noted, left out, moved in between; then twice in a row', async () => {
      const { client, tue, all } = await sixWeeks();
      const before = await allReads(client, all);
      const { change_id } = await save(client, tue[0], (d) => ({ ...swap()(d), also: tue.slice(1) }));
      const [w1, w2, w3, w4, w5, w6] = tue;
      await trained(client, w1, (await coachDay(client, w1)).exercises[0].order);
      await finish(client, w1);
      await save(client, w2, (d) => ({ exercises: d.exercises.map((e: any) => ({ from: e.order, sets: 2 })) })); // a deload typed after it
      await builder.updateAssignment(KIM, w3, { client_note: 'Bring a belt' } as any);
      await prisma.clientWorkoutAssignment.update({ where: { id: w4 }, data: { scheduled_for: new Date(monday + 24 * DAY) } });
      await builder.updateAssignment(client, w5, { skip: true } as any);
      const kept = [w1, w2, w3, w5];
      const stands = await bytes(client, kept);
      const out = await undo(client, change_id, tue);
      const untouched = (await bytes(client, kept)) === stands;
      const four = await reads(client, w4);
      four.coach.day = before[w4].coach.day;
      say('C2', 'back', named(out.back, tue), 'stayed', named(out.stayed, tue), 'those untouched', untouched, 'w6 as before', same(await reads(client, w6), before[w6]), 'w4 (moved) as before', same(four, before[w4]));
      expect([out.back, out.stayed, untouched, same(four, before[w4])]).toEqual([[w4, w6], kept, true, true]);

      const two = await sixWeeks();
      const c0 = await allReads(two.client, two.tue);
      const c1 = await save(two.client, two.tue[0], (d) => ({ ...swap()(d), also: two.tue.slice(1) }));
      const s1 = await allReads(two.client, two.tue);
      const c2 = await save(two.client, two.tue[1], (d) => ({ ...sets(6)(d), note: 'Six', also: two.tue.slice(2) }));
      const s2 = await allReads(two.client, two.tue);
      const u2 = await undo(two.client, c2.change_id, two.tue);
      const after2 = await allReads(two.client, two.tue);
      const u1 = await undo(two.client, c1.change_id, two.tue);
      say('C2', 'twice: second change on', named(c2.changed, two.tue), 'taken back', named(u2.back, two.tue), 'reads as after the first', same(after2, s1), 'then the first one: back', named(u1.back, two.tue), 'stayed', named(u1.stayed, two.tue));
      const one = await reads(two.client, two.tue[0]);
      say('C2', 'week 1 as given again', same(one, c0[two.tue[0]]), 'second change differed', !same(s1, s2));
      expect([u2.back, same(after2, s1)]).toEqual([c2.changed, true]);
    }, 120_000);

    it('C3 taken off the plan; the same key after one more day is gone', async () => {
      const { client, tue } = await sixWeeks();
      const { change_id } = await save(client, tue[0], (d) => ({ ...swap()(d), also: tue.slice(1) }));
      const off = (ids: string[]) => prisma.$transaction((tx) => takeOffPlan(tx, { actorId: KIM, tenantId: KIM, clientId: client }, { workoutIds: ids }));
      await off(tue.slice(2));
      const key = randomUUID();
      const out = await undo(client, change_id, tue, key);
      await off([tue[1]]);
      const again = await undo(client, change_id, tue, key);
      await off([tue[0]]);
      const rows = await audited(client);
      const last = await undo(client, change_id, tue, key);
      say('C3', 'back', named(out.back, tue), 'stayed', named(out.stayed, tue), 'same key after w2 is gone: back', named(again.back, tue), 'after all are gone: back', last.back.length, 'audit rows more', (await audited(client)) - rows);
      expect(out.back).toEqual(tue.slice(0, 2));
      // A client who trains a day that was taken off after the undo gets the day as it stood.
      const brought = await finish(client, tue[0]);
      const mine: any = await builder.getMyAssignment(client, tue[0]);
      say('C3', 'finished after it was taken off', !!brought?.completed_at, mine.exercises[0].exercise_external_id, mine.coach_changes);
    }, 120_000);

    it('C4 begun before the change, or on the changed day, and finished after the undo', async () => {
      const { client, tue } = await sixWeeks();
      const before = await allReads(client, tue);
      const first = (await coachDay(client, tue[0])).exercises[0].order;
      const { change_id } = await save(client, tue[0], (d) => ({ ...swap()(d), note: 'New', also: tue.slice(1) }));
      const second = (await coachDay(client, tue[1])).exercises[0].order;
      const out = await undo(client, change_id, tue);
      await trained(client, tue[0], first);
      await finish(client, tue[0]);
      await trained(client, tue[1], second);
      await finish(client, tue[1]);
      const [a, b] = [await reads(client, tue[0]), await reads(client, tue[1])];
      const { state: _s, can_change: _c, kept_earlier, ...rest } = a.coach;
      const { state: _t, can_change: _d, kept_earlier: _k, ...was } = before[tue[0]].coach;
      say('C4', 'back', out.back.length, 'begun as given: reads as before', same(rest, was), 'kept_earlier', kept_earlier, 'client told', a.client.told);
      say('C4', 'begun on the change: shows', b.client.rows[0].exercise_external_id, 'kept_earlier', b.coach.kept_earlier, 'client told', b.client.told);
      expect([same(rest, was), b.client.rows[0].exercise_external_id]).toEqual([true, 'seed:legs-002']);
    }, 120_000);

    it('C5 what the client hears', async () => {
      const heard = async (client: string) => {
        await pause();
        await outbox.drain();
        const where = { user_id: client, kind: 'workout_updated' };
        const pushes = await prisma.pushOutbox.findMany({ where: { user_id: client }, orderBy: { created_at: 'asc' } });
        return `rows in the inbox ${await prisma.notification.count({ where })}, pushes ${pushes.map((p) => p.status).join(' ') || 'none'}`;
      };
      const rows = () => [ex(1, 'seed:legs-001', { weight_lbs: 100 }), ex(2, 'plank')];
      const one = await person(KIM);
      const [day, next] = [await planned(one, rows(), today + DAY), await planned(one, rows(), today + 2 * DAY)];
      const c = await save(one, day, (d) => ({ ...swap()(d), also: [next] }));
      await pause();
      const key = randomUUID();
      await undo(one, c.change_id, [day, next], key);
      say('C5', 'taken back before the push went out', await heard(one));

      const two = await person(KIM);
      const [d2, n2] = [await planned(two, rows(), today + DAY), await planned(two, rows(), today + 2 * DAY)];
      const c2 = await save(two, d2, (d) => ({ ...swap()(d), also: [n2] }));
      say('C5', 'the change', await heard(two));
      const long = { created_at: new Date(Date.now() - 11 * 60_000) };
      await prisma.notification.updateMany({ where: { user_id: two }, data: long });
      await undo(two, c2.change_id, [d2, n2], key);
      say('C5', 'taken back 11 minutes later', await heard(two));
      await prisma.notification.updateMany({ where: { user_id: two }, data: long });
      await undo(two, c2.change_id, [d2, n2], key);
      say('C5', 'the same key again', await heard(two));

      // Closed for want of payment: the rule's own answer is put in its place.
      const three = await person(KIM);
      const [d3, n3] = [await planned(three, rows(), today + DAY), await planned(three, rows(), today + 2 * DAY)];
      const pieces = jest.requireMock('../../src/checkout/dunning-v2/unpaid-plan-pieces');
      const spy = jest.spyOn(pieces, 'closedPieces').mockResolvedValue({ ids: [d3, n3], program_keys: [] });
      const c3 = await save(three, d3, (d) => ({ ...swap()(d), also: [n3] }));
      const u3 = await undo(three, c3.change_id, [d3, n3]);
      const three3 = await heard(three);
      say('C5', 'a closed plan: asked', spy.mock.calls.length, 'back', u3.back.length, three3);
      spy.mockRestore();
      expect(u3.back.length).toBe(2);
    }, 120_000);

    it('C8 a second copy of the save after its undo; an earlier change of another coach', async () => {
      const { client, tue } = await sixWeeks();
      const day = await coachDay(client, tue[0]);
      for (const [what, body] of [
        ['a note alone', { note: 'Only this' }],
        ['exercises and note', { ...swap()(day), note: 'Both' }],
      ] as const) {
        const now = await coachDay(client, tue[0]);
        const exercises = body.exercises && swap()(now).exercises;
        const sent = { ...body, ...(exercises ? { exercises } : {}), version: now.version };
        const key = randomUUID();
        const out = await plan.saveDay(caller, client, tue[0], sent, key, none);
        const own = randomUUID();
        await undo(client, out.change_id, [tue[0]], own);
        const stands = await bytes(client);
        const again = await plan.saveDay(caller, client, tue[0], sent, key, none).catch((e: any) => ({ status: e.status }));
        say('C8', what, 'the same save once more after its undo: written', stands !== (await bytes(client)), 'changed', again.changed?.length ?? again.status, 'note now', (await coachDay(client, tue[0])).note);
        const last = await undo(client, out.change_id, [tue[0]], own);
        say('C8', what, 'then the same undo once more: back', last.back.length);
      }
      const O = await person(null);
      const id = tue[2];
      await prisma.user.update({ where: { id: client }, data: { coach_id: O } });
      const d = await coachDayAs(O, client, id);
      await plan.saveDay({ id: O, role: 'coach' }, client, id, { version: d.version, ...sets(6)(d) }, randomUUID(), none);
      await prisma.user.update({ where: { id: client }, data: { coach_id: KIM } });
      const was = (await reads(client, id)).client.told;
      const c = await save(client, id, swap());
      await undo(client, c.change_id, [id]);
      const now = (await reads(client, id)).client.told;
      say('C8', 'who is named: before', was.by === O ? 'the other coach' : was.by, 'after the undo', now.by === KIM ? 'the one who took it back' : now.by, 'the rest alike', same({ ...was, by: 0 }, { ...now, by: 0 }));
    }, 120_000);

    it('C6 two at the same moment', async () => {
      const tally: Record<string, number> = {};
      const add = (what: string) => (tally[what] = (tally[what] ?? 0) + 1);
      for (let n = 0; n < 6; n++) {
        const client = await person(KIM);
        const rows = () => [ex(1, 'seed:legs-001', { weight_lbs: 100 }), ex(2, 'plank')];
        const ids = [await planned(client, rows(), monday), await planned(client, rows(), monday + DAY), await planned(client, rows(), monday + 2 * DAY)];
        const before = await allReads(client, ids);
        const c = await save(client, ids[0], (d) => ({ ...swap()(d), note: 'New', also: ids.slice(1) }));
        const key = randomUUID();
        if (n < 2) {
          const [a, b] = await Promise.all([undo(client, c.change_id, ids, key), undo(client, c.change_id, ids, key)]);
          add(`one key: same answer ${same(a, b)}, back ${a.back.length}, audit rows ${(await audited(client)) - 1}`);
        } else if (n < 4) {
          const [a, b] = await Promise.all([undo(client, c.change_id, ids), undo(client, c.change_id, ids)]);
          add(`two keys: back ${[a.back.length, b.back.length].sort().join(' and ')}, as before ${same(before, await allReads(client, ids))}`);
        } else {
          const day = await coachDay(client, ids[1]);
          const [a, b] = await Promise.all([
            undo(client, c.change_id, ids),
            plan.saveDay(caller, client, ids[1], { version: day.version, ...sets(6)(day) }, randomUUID(), none).catch((e: any) => e.status),
          ]);
          const now = (await reads(client, ids[1])).client.rows[0];
          add(`a save beside it: back ${a.back.length}, the save ${b === 409 ? 409 : 'went'}, day reads ${now.exercise_external_id} ${now.sets}`);
        }
      }
      say('C6', tally);
    }, 120_000);

    it('C7 201 days, and random changes with the numbers going through the database', async () => {
      const client = await person(KIM);
      const ids: string[] = [];
      for (let n = 0; n < 201; n++) ids.push(await planned(client, tuesday(n % 6), monday + n * DAY));
      const texts = async (only = ids) =>
        (await prisma.clientWorkoutAssignment.findMany({ where: { id: { in: only } }, include: { snapshot: true, adjustment_proposals: { where: { status: 'approved' }, select: { applied_change: true, decided_at: true } } }, orderBy: { scheduled_for: 'asc' } })).map((d) => [d.id, view(d)]);
      const before = await texts();
      const c = await save(client, ids[0], (d) => ({ ...swap()(d), note: 'New', also: ids.slice(1) }));
      const t = Date.now();
      const out = await undo(client, c.change_id, ids);
      say('C7', '201 days: changed', c.changed.length, 'back', out.back.length, 'as before', same(before, await texts()), `${Date.now() - t} ms`);
      expect([out.back.length, same(before, await texts())]).toEqual([c.changed.length, true]);

      const d = dice(20261226);
      const make = random(d);
      const few = ids.slice(0, 6);
      let [changes, days, wrong, twice] = [0, 0, 0, 0];
      for (const id of few) await prisma.clientWorkoutAssignmentSnapshot.update({ where: { assignment_id: id }, data: { exercises_json: make.day(), coach_edits_json: Prisma.DbNull } });
      for (let n = 0; n < 150; n++) {
        const pickDays = async () => new Map((await texts(few)) as any);
        const was = await pickDays();
        const rows = parseAssignmentRows((await prisma.clientWorkoutAssignmentSnapshot.findFirstOrThrow({ where: { assignment_id: few[0] } })).exercises_json);
        const sent = await save(client, few[0], () => ({ exercises: make.list(rows), ...(n % 4 ? {} : { note: `N ${n}` }), also: few.slice(1) }));
        if (!sent.changed.length) continue;
        changes++;
        const mid = await pickDays();
        const key = randomUUID();
        const back = await undo(client, sent.change_id, few, key);
        const now = await pickDays();
        days += back.back.length;
        if (!same(back.back, few.filter((id) => sent.changed.includes(id)))) wrong++;
        for (const id of few) if (!same(was.get(id), now.get(id))) { wrong++; if (wrong < 3) say('C7', 'DIFFERS', n, was.get(id), now.get(id)); }
        if (n % 2) {
          const redo = await undo(client, key, few);
          if (!same(redo.back, back.back)) twice++;
          const once = await pickDays();
          for (const id of few) if (!same(mid.get(id), once.get(id))) twice++;
        }
      }
      say('C7', 'random: changes', changes, 'days taken back', days, 'wrong', wrong, 'wrong after an undo of the undo', twice);
      expect([wrong, twice]).toEqual([0, 0]);
    }, 400_000);
  });

  it('D: lines undone one at a time', () => {
    const at = '/tmp/lo-mut';
    fs.rmSync(at, { recursive: true, force: true });
    fs.mkdirSync(at);
    for (const f of ['src', 'test', 'package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js', 'jest.rls.config.js'])
      fs.cpSync(f, `${at}/${f}`, { recursive: true });
    fs.symlinkSync(fs.realpathSync('node_modules'), `${at}/node_modules`);
    for (const a of [['init', '-q'], ['add', 'src']]) spawnSync('git', a, { cwd: at });
    const MEM = ['test/plan-day-undo.spec.ts', 'test/plan-day-edits.spec.ts', 'test/plan-day-later.spec.ts', 'test/plan-days-tell-be.spec.ts'];
    const LIVE = ['test/rls/plan-days-save-be.spec.ts'];
    const run = (kind: string) => {
      const live = kind === 'live';
      const args = ['jest', '--config', live ? 'jest.rls.config.js' : 'jest.config.js', ...(live ? LIVE : MEM), '--runInBand', '--testTimeout=60000', '--forceExit', '--json', '--outputFile=/tmp/lo-mut.json'];
      if (live) args.push('-t', 'taken back|swapped on every day');
      fs.rmSync('/tmp/lo-mut.json', { force: true });
      const t = Date.now();
      const p = spawnSync('npx', args, { cwd: at, encoding: 'utf8', timeout: 240_000, env: process.env });
      const none = { bad: -1, all: 0, names: [(p.stderr || '').slice(-900)] };
      if (!fs.existsSync('/tmp/lo-mut.json')) return { ...none, s: (Date.now() - t) / 1000 };
      const j = JSON.parse(fs.readFileSync('/tmp/lo-mut.json', 'utf8'));
      const names = j.testResults.flatMap((f: any) => [
        ...(f.assertionResults.length ? [] : [`SUITE ${String(f.message).slice(0, 500)}`]),
        ...f.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title),
      ]);
      return { bad: j.numFailedTests + j.numRuntimeErrorTestSuites, all: j.numPassedTests + j.numFailedTests, names, s: Math.round((Date.now() - t) / 1000) };
    };
    const base = Object.fromEntries(['mem', 'live'].map((k) => [k, run(k)]));
    say('D', 'as it stands', base);
    if (base.mem.bad || base.live.bad) return;
    const breaks = JSON.parse(fs.readFileSync('test/rls/lo-breaks.json', 'utf8'));
    const green: string[] = [];
    for (const { name, file, find, put, kind } of breaks) {
      const whole = fs.readFileSync(`${at}/${file}`, 'utf8');
      if (whole.split(find).length !== 2) {
        say('D', name, 'NOT FOUND ONCE');
        continue;
      }
      fs.writeFileSync(`${at}/${file}`, whole.replace(find, () => put));
      const out = run(kind);
      fs.writeFileSync(`${at}/${file}`, whole);
      if (out.bad === 0) green.push(name);
      say('D', kind, name, `${out.bad} of ${out.all} red`, out.names.slice(0, 3), `${out.s} s`);
    }
    say('D', 'stayed green', green);
  }, 1_200_000);
});
