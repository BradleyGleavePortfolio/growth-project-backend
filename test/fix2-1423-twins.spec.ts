// @ts-nocheck
/** Throwaway, fix round 2 of growth-project-backend#1423: random saves with the phone's own steps, and the sign-up programs. Never merged. */
import { readdirSync, readFileSync, writeSync } from 'fs';
import { join } from 'path';
jest.mock('../src/workout/same-exercise', () => {
  const real = jest.requireActual('../src/workout/same-exercise');
  const seen = new Map();
  return {
    ...real,
    rowOf: (id, name) => {
      if (name !== undefined) return real.rowOf(id, name);
      if (!seen.has(id)) seen.set(id, real.rowOf(id, undefined));
      return seen.get(id);
    },
  };
});
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import { aloneIsNormal, changesOf, keyOf, leavesAll, placedRows, versionText, withNewNumbers } from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import { parseAssignmentRows } from '../src/workout-builder/plan-exercise-fields';
import * as phone from './fix2-1423-phone-draft';

jest.setTimeout(900000);
const say = (...parts) => writeSync(1, `FIX2| ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`);
const state = (rows) => ({ rows, note: null, edits: null, roman: [] });
const read = (s) => {
  const marks = changesOf(s.rows, s.edits, []);
  return {
    id: 'd', version: versionText(s.rows, s.note), note: null, removed: marks.removed,
    exercises: s.rows.map((r, i) => ({ ...r, key: keyOf(r.exercise_external_id), alternatives: (r.alternative_external_ids ?? []).length, ...marks.rows[i] })),
  };
};
let n = 0;
function save(edited, later, body) {
  const change = { id: `k${++n}`, by: 'coach', at: 'now', note: null };
  const list = placedRows(edited.rows, body.exercises);
  if (!list || leavesAll(edited.rows, list)) return { list, edited, later, changed: [] };
  const next = { ...edited, ...withNewNumbers(edited, aloneIsNormal(list), change) };
  const carry = changeFor(edited.rows, list);
  const changed = [];
  const after = later.map((s, i) => {
    const its = carry(s.rows);
    const out = its && withNewNumbers(s, its, change);
    if (!out) return s;
    changed.push(i);
    return { ...s, ...out };
  });
  return { list, edited: next, later: after, changed };
}
const nth = (d, i) => d.rows[i].key;
const swap = (i, id) => (d) => phone.swapRow(d, nth(d, i), id);
const set = (i, change) => (d) => phone.changeRow(d, nth(d, i), change);
const off = (i) => (d) => phone.removeRow(d, nth(d, i));
const add = (id, change = null) => (d) => {
  const next = phone.addRow(d, id);
  return change ? phone.changeRow(next, next.rows[next.rows.length - 1].key, change) : next;
};
const move = (i, way) => (d) => phone.moveRow(d, nth(d, i), way);
const short = (r) => keyOf(r.exercise_external_id);
const line = (r) =>
  [short(r), `${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}`, `/${r.rest_seconds ?? '-'}`, `@${r.weight_lbs ?? '-'}`,
    JSON.stringify(r.notes?.trim() || null), r.superset_group_id ? `(${r.superset_group_id})` : ''].join(' ');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const origin = (s, r) => s.edits?.origins?.[r.order] ?? r.order;
/** What a row of the edited day, of the twin, says in full: its text, its swap choices and the first number it came from. */
const whole = (r, from) => [line(r), r.alternative_external_ids ?? [], from];

it.each([1423, 20261225, 77])('random saves with the steps of the phone, supersets in, seed %i', (seed) => {
  let last = seed;
  const rnd = () => (last = (last * 48271) % 2147483647) / 2147483647;
  const pick = (...from) => from[Math.floor(rnd() * from.length)];
  const names = ['seed:legs-001', 'back-squat', 'seed:legs-002', 'leg-press', 'push-up', 'plank', 'row', 'curl', 'fix2-own'];
  const random = () => {
    const rows = [];
    const size = 1 + Math.floor(rnd() * 6);
    while (rows.length < size) {
      const block = rnd() < 0.35 ? 2 + Math.floor(rnd() * 2) : 1;
      const [sets, g] = [pick(2, 3, 4), block > 1 || rnd() < 0.05 ? `g${rows.length}` : null];
      for (let b = 0; b < block; b++)
        rows.push({
          exercise_external_id: pick(...names), order: rows.length + 1, sets, reps_or_duration_seconds: pick(3, 5, 8, 10, 15), unit: pick('reps', 'reps', 'reps', 'seconds'),
          weight_lbs: pick(null, 0, 45, 95, 185), rest_seconds: pick(60, 90, null), superset_group_id: g, notes: pick(null, null, 'Slow'), alternative_external_ids: pick([], ['choice']),
        });
    }
    return rows;
  };
  const c = { saves: 0, twins: 0, twinsWithSuperset: 0, twinStays: 0, exact: 0, addedStandsAlready: 0, movedSaves: 0, outOfSuperset: 0, swaps: 0, laterDays: 0, rows: 0, weights: 0,
    OFF: 0, LOST: 0, WEIGHT: 0, OLD_WEIGHT: 0, EMPTY: 0, MORE_OFTEN: 0, SPLIT: 0, swappedWeightKept: 0, swappedWeightNone: 0, otherWeightTaken: 0, raisedByTheCoach: 0, ownLighterKept: 0, UP: 0, UP_UNTOUCHED: 0, GONE: 0 };
  const ex = {};
  while (c.saves < 12000) {
    const here = random();
    const build = here.map((x) => ({ ...x, reps_or_duration_seconds: x.reps_or_duration_seconds + 1, weight_lbs: x.weight_lbs ? x.weight_lbs + 10 : x.weight_lbs }));
    const later = [here.map((x) => ({ ...x })), build, random(), random(), here.map((x) => ({ ...x, weight_lbs: x.weight_lbs ? x.weight_lbs - 10 : x.weight_lbs }))].map(state);
    let draft = phone.openDraft(read(state(here)));
    for (let k = 1 + Math.floor(rnd() * 4); k > 0; k--) {
      const i = Math.floor(rnd() * draft.rows.length);
      const what = rnd();
      if (what < 0.25)
        draft = set(i, pick({ sets: pick(2, 3, 4, 5) }, { reps_or_duration_seconds: pick(3, 5, 6, 12) }, { weight_lbs: pick(null, 0, 80, 205) }, { rest_seconds: 120 }, { notes: pick(null, 'Deep') },
          { reps_or_duration_seconds: 30, unit: 'seconds' }, { reps_or_duration_seconds: pick(3, 10), weight_lbs: pick(135, 225) }))(draft);
      else if (what < 0.5) { draft = swap(i, pick(...names))(draft); if (rnd() < 0.6) draft = set(i, { weight_lbs: pick(0, 100.5, 333.5) })(draft); }
      else if (what < 0.6) draft = add(pick(...names), rnd() < 0.5 ? { sets: pick(1, 4), weight_lbs: pick(null, 20) } : null)(draft);
      else if (what < 0.72) draft = off(i)(draft);
      else if (what < 0.84) draft = move(i, pick('up', 'down'))(draft);
      else if (draft.rows.length > 1) {
        const row = draft.rows[i];
        draft = add(row.exercise_external_id, rnd() < 0.5 ? { sets: row.sets, reps_or_duration_seconds: row.reps_or_duration_seconds, unit: row.unit, weight_lbs: row.weight_lbs, rest_seconds: row.rest_seconds, notes: row.notes } : null)(off(i)(draft));
      }
    }
    const body = phone.saveBody(draft);
    if (!body?.exercises) continue;
    c.saves++;
    const out = save(state(here), later, body);
    const { list } = out;
    const gone = here.filter((x) => !list.some((p) => p.from === x.order));
    const isAgain = [];
    const rest = [...gone];
    /** Each row of the edited day as the twin has to have it; null: it does not come there. */
    const expected = list.map((p, i) => {
      if (p.from !== null) return whole(aloneIsNormal(list)[i], p.from);
      const at = rest.findIndex((x) => short(x) === short(p));
      if (at >= 0) {
        const [x] = rest.splice(at, 1);
        isAgain.push(x);
        return whole({ ...p, alternative_external_ids: x.alternative_external_ids }, x.order);
      }
      const stands = list.some((q, j) => q !== p && short(q) === short(p) && (q.from !== null || j < i || gone.some((x) => short(x) === short(q))));
      return stands ? null : whole(p, 'added');
    });
    if (isAgain.length) c.movedSaves++;
    if (isAgain.some((x) => aloneIsNormal(here).some((y) => y.order === x.order && y.superset_group_id))) c.outOfSuperset++;
    // 1. The twin.
    c.twins++;
    if (aloneIsNormal(here).some((x) => x.superset_group_id)) c.twinsWithSuperset++;
    if (!out.changed.includes(0)) c.twinStays++;
    const twin = out.later[0];
    const has = aloneIsNormal(twin.rows).map((x) => {
      const from = origin(twin, x);
      return whole(x, here.some((y) => y.order === from) ? from : 'added');
    });
    const want = expected.filter((e) => e !== null);
    const sorted = (all) => all.map((e) => JSON.stringify(e)).sort();
    // Beside an added exercise that stands there already the next added one stands behind that one (rule f): the order may differ.
    const ok = want.length < expected.length ? same(sorted(has), sorted(want)) : same(has, want);
    if (!ok) { c.OFF++; if ((ex.off = (ex.off ?? 0) + 1) <= 5) say('OFF before', here.map(line), 'list', body.exercises, 'want', want, 'has', has); }
    else if (want.length < expected.length) c.addedStandsAlready++;
    else c.exact++;
    // 2. Every later day.
    out.later.forEach((s, d) => {
      const was = later[d].rows;
      c.laterDays++;
      if (!s.rows.length) c.EMPTY++;
      const count = (rows, k) => rows.filter((x) => short(x) === k).length;
      const more = (k) => (count(here, k) ? Math.max(0, count(was, k) - count(here, k)) : 0);
      for (const old of was) {
        if (s.rows.some((x) => origin(s, x) === old.order)) continue;
        const k = short(old);
        const takenOff = gone.filter((x) => short(x) === k).length > isAgain.filter((x) => short(x) === k).length;
        const to = here.filter((x) => short(x) === k).flatMap((x) => list.filter((p) => p.from === x.order).map(short)).filter((t) => t !== k);
        const full = to.some((t) => count(s.rows, t) >= count(list, t) + more(t));
        if (!takenOff && !full) { c.LOST++; if ((ex.lost = (ex.lost ?? 0) + 1) <= 5) say('LOST', here.map(line), body.exercises, was.map(line), s.rows.map(line)); }
      }
      if (!out.changed.includes(d)) return;
      for (const k of new Set(s.rows.map(short))) {
        const stoodFor = here.filter((x) => list.some((p) => p.from === x.order && short(p) === k)).map(short);
        if (count(s.rows, k) > Math.max(count(list, k) + more(k), ...[k, ...stoodFor].map((y) => count(was, y)))) { c.MORE_OFTEN++; ex.more ??= say('MORE', here.map(line), body.exercises, was.map(line), s.rows.map(line)) ?? 1; }
      }
      for (const x of s.rows) {
        c.rows++;
        const old = was.find((o) => o.order === origin(s, x));
        const swapped = old && short(old) !== short(x);
        const goesBy = list.filter((p) => short(p) === short(x));
        const countFits = (g) => g.unit === x.unit && 4 * x.reps_or_duration_seconds <= 5 * g.reps_or_duration_seconds;
        if (old && !swapped && (x.weight_lbs ?? 0) > (old.weight_lbs ?? 0)) {
          const pairs = goesBy.flatMap((p) => here.filter((h) => short(h) === short(x) && (p.from === null || p.from === h.order)).map((h) => [h, p]));
          if (pairs.some(([h, p]) => p.weight_lbs === x.weight_lbs && h.weight_lbs === old.weight_lbs && h.weight_lbs !== p.weight_lbs)) c.raisedByTheCoach++;
          else { c.UP++; if (pairs.every(([h, p]) => h.weight_lbs === p.weight_lbs)) c.UP_UNTOUCHED++; if ((ex.up = (ex.up ?? 0) + 1) <= 3) say('UP', here.map(line), body.exercises, was.map(line), s.rows.map(line)); }
        }
        if (old && !swapped && old.weight_lbs && !x.weight_lbs && goesBy.every((p) => p.weight_lbs)) { c.GONE++; ex.gone ??= say('GONE', here.map(line), body.exercises, was.map(line), s.rows.map(line)) ?? 1; }
        const ownLighter = old && !swapped && x.weight_lbs && old.weight_lbs === x.weight_lbs && !countFits(old) && goesBy.some((p) => p.weight_lbs > x.weight_lbs && countFits(p));
        if (ownLighter) c.ownLighterKept++;
        if (swapped) c.swaps++;
        if (swapped && list.some((p) => p.from !== null && short(p) === short(x) && p.weight_lbs)) x.weight_lbs ? c.swappedWeightKept++ : c.swappedWeightNone++;
        if (!x.weight_lbs) continue;
        c.weights++;
        const fits = (g) => g.weight_lbs === x.weight_lbs && g.unit === x.unit && 4 * x.reps_or_duration_seconds <= 5 * g.reps_or_duration_seconds;
        const fromHere = list.some((p) => short(p) === short(x) && fits(p));
        const itsOwn = old && !swapped && fits(old);
        if (!fromHere && !itsOwn && !ownLighter) { c.WEIGHT++; if ((ex.weight = (ex.weight ?? 0) + 1) <= 5) say('WEIGHT', here.map(line), body.exercises, was.map(line), s.rows.map(line)); }
        if (swapped && !list.some((p) => short(p) === short(x) && p.weight_lbs === x.weight_lbs)) c.OLD_WEIGHT++;
        if (swapped) {
          const by = here.filter((h) => short(h) === short(old) && list.some((p) => p.from === h.order && short(p) === short(x) && p.weight_lbs === x.weight_lbs));
          if (!by.some((h) => (!h.weight_lbs && !old.weight_lbs) || (h.weight_lbs !== null && old.weight_lbs !== null && old.weight_lbs >= h.weight_lbs))) { c.OLD_WEIGHT++; ex.lighter ??= say('LIGHTER', here.map(line), body.exercises, was.map(line), s.rows.map(line)) ?? 1; }
        }
        if (old && !swapped && x.weight_lbs !== old.weight_lbs && !here.some((h) => short(h) === short(x) && h.weight_lbs === old.weight_lbs)) c.otherWeightTaken++;
      }
      // Two that stood side by side in a superset, both still there and neither taken off nor touched by a new order, are still one.
      if (d >= 2) {
        const moved = new Set(isAgain.map(short));
        const [b4, now] = [aloneIsNormal(was), aloneIsNormal(s.rows)];
        const groups = new Set(b4.map((x) => x.superset_group_id).filter(Boolean));
        for (const g of groups) {
          const stay = now.filter((x) => b4.some((o) => o.order === origin(s, x) && o.superset_group_id === g && !moved.has(short(o))));
          if (stay.length > 1 && stay.some((x) => x.superset_group_id !== g) && was.map(short).join() !== here.map(short).join()) { c.SPLIT++; if ((ex.split = (ex.split ?? 0) + 1) <= 5) say('SPLIT', here.map(line), body.exercises, was.map(line), now.map(line)); }
        }
      }
    });
  }
  say('random', seed, c);
  expect(c).toMatchObject({ OFF: 0, LOST: 0, WEIGHT: 0, OLD_WEIGHT: 0, EMPTY: 0, MORE_OFTEN: 0, SPLIT: 0, UP: 0, UP_UNTOUCHED: 0, GONE: 0 });
});

it('the sign-up programs, all mixes: each exercise, and all of one that stands twice, swapped on every day and back', () => {
  const seedDir = join(__dirname, '..', 'seed');
  const file = readdirSync(seedDir).find((name) => name.endsWith('-programs.v1.json'));
  const fx = parseFixture(readFileSync(join(seedDir, file), 'utf8'));
  const programs = [];
  for (const p of fx.programs)
    for (const v of p.frequency_variants ?? [])
      for (const equipment_variant of ['gym', 'home-dumbbells', 'supported-unloaded'])
        for (const overlay of [null, 'extra-care']) {
          try {
            const plans = materialiseClientPlans(p.plans, p.fixture_key, { selected_days: v.days_per_week, equipment_variant, overlay }, fx.materialisation);
            const days = plans.map((x) => parseAssignmentRows(x.exercises));
            if (!programs.some((o) => same(o.days, days))) programs.push({ name: `${p.fixture_key}/${v.days_per_week}/${equipment_variant}/${overlay}`, days });
          } catch { /* a mix the app does not give */ }
        }
  say('programs', programs.length, programs.map((p) => `${p.name}:${p.days.length}`));
  const c = { swaps: 0, dayReads: 0, lost: 0, lostAtTap1: 0, notAsGiven: 0, onlyZeroOrNone: 0, onlyTheNote: 0, editedOff: 0 };
  const plain = (s, notes = false, zero = false) => aloneIsNormal(s.rows).map((r) => line({ ...r, notes: notes ? r.notes : null, weight_lbs: zero ? r.weight_lbs || null : r.weight_lbs }));
  for (const { name, days } of programs)
    days.forEach((given, d) => {
      const others = days.filter((_, i) => i !== d);
      const keys = given.map(short);
      const groups = [...given.map((_, i) => [i]), ...keys.flatMap((k, i) => (keys.indexOf(k) === i && keys.lastIndexOf(k) > i ? [keys.flatMap((x, j) => (x === k ? [j] : []))] : []))];
      for (const g of groups) {
        c.swaps++;
        const visit = (edited, later, to) => {
          let draft = phone.openDraft(read(edited));
          for (const i of g) draft = swap(i, to)(draft);
          return save(edited, later, phone.saveBody(draft));
        };
        const [start, rest] = [state(given), others.map(state)];
        const one = visit(start, rest, 'fix2-outside');
        one.later.forEach((s, i) => { if (s.rows.length < others[i].length) c.lostAtTap1++; });
        const back = visit(one.edited, one.later, keys[g[0]]);
        if (!same(plain(back.edited, true), plain(start, true))) c.editedOff++;
        back.later.forEach((s, i) => {
          c.dayReads++;
          if (s.rows.length < others[i].length) { c.lost++; if (c.lost < 4) say('LOST', name, g, plain(rest[i]), plain(s)); }
          if (same(plain(s, true), plain(rest[i], true))) return;
          if (same(plain(s), plain(rest[i]))) c.onlyTheNote++;
          else if (same(plain(s, false, true), plain(rest[i], false, true))) c.onlyZeroOrNone++;
          else { c.notAsGiven++; if (c.notAsGiven < 4) say('NOT AS GIVEN', name, g, plain(rest[i]), plain(s)); }
        });
      }
    });
  say('sign-up', c);
  expect(c).toMatchObject({ dayReads: 18816, lost: 0, lostAtTap1: 0, notAsGiven: 0, editedOff: 0 });
});
