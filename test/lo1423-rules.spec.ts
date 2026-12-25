/** LO lens, round 1 of growth-project-backend#1423: own examples, a second model of rules a to i, and the phone's own steps. */
const E = () => jest.requireActual('../src/workout-builder/plan-day-edits');
const C = () => jest.requireActual('../src/workout-builder/plan-day-later');

const ID: Record<string, string> = { squat: 'seed:legs-001', front: 'seed:legs-002', push: 'seed:push-003' };
const nameOf = (id: string) => Object.keys(ID).find((n) => ID[n] === id) ?? id;
type R = any;
const ex = (order: number, id: string, over: any = {}): R => ({
  exercise_external_id: ID[id] ?? id, order, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 90,
  weight_lbs: null, superset_group_id: null, notes: null, alternative_external_ids: [], ...over,
});
const show = (r: R) =>
  `${nameOf(r.exercise_external_id)} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}` +
  `${r.rest_seconds === 90 ? '' : ` /${r.rest_seconds}`}${r.weight_lbs === null ? '' : ` @${r.weight_lbs}`}` +
  `${r.notes === null ? '' : ` "${r.notes}"`}${r.superset_group_id === null ? '' : ` (${r.superset_group_id})`}`;
const text = (rows: R[] | null) => (rows ? rows.map(show).join(' | ') : 'STAYS');
/** What the save does with one later day: carried, then numbered as the service does. */
const land = (here: R[], list: any[], there: R[]) => {
  const placed = E().placedRows(here, list);
  const carried = C().changeFor(here, placed)(there);
  if (!carried) return null;
  const state = { rows: there, note: null, edits: null, roman: [] };
  return E().withNewNumbers(state, carried, { id: 'k', by: 'c', at: 't', note: null }).rows as R[];
};
const lines: string[] = [];
const tell = (what: string, here: R[], list: any[], ...days: R[][]) => {
  const after = E().aloneIsNormal(E().placedRows(here, list));
  lines.push(`LO> ${what}`, `LO>   edited before: ${text(here)}`, `LO>   edited after : ${text(after)}`);
  const out = days.map((there) => {
    const now = text(land(here, list, there));
    lines.push(`LO>   later before : ${text(there)}`, `LO>   later after  : ${now}`);
    return now;
  });
  return out;
};
afterAll(() => {
  for (const l of lines) process.stdout.write(`${l}\n`);
});
const swap = (from: number, id: string, more: object = {}) => ({ from, exercise_external_id: ID[id] ?? id, ...more });
const add = (id: string, over: object = {}) => ({
  exercise_external_id: ID[id] ?? id, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, ...over,
});

describe('LO own example for each line', () => {
  it('a: old and new id; second of two; more there than here', () => {
    expect(tell('a1 an old id here, the new one there', [ex(1, 'back-squat', { sets: 4 })], [{ from: 1, sets: 5 }],
      [ex(2, 'row'), ex(9, 'squat', { sets: 4, reps_or_duration_seconds: 6 })])).toEqual(['row 3x10 | squat 5x6']);
    const two = [ex(1, 'squat', { sets: 1, weight_lbs: 95 }), ex(2, 'squat', { sets: 4, weight_lbs: 185 })];
    expect(tell('a2 the top set gets one set more', two, [{ from: 1 }, { from: 2, sets: 5 }],
      [ex(1, 'squat', { sets: 1, weight_lbs: 95 }), ex(2, 'squat', { sets: 4, weight_lbs: 205 })],
      [ex(1, 'squat', { sets: 4, weight_lbs: 205 })])).toEqual(['squat 1x10 @95 | squat 5x10 @205', 'STAYS']);
    expect(tell('a3 all squats swapped: a third one there goes with the last', two, [swap(1, 'legpress'), swap(2, 'legpress')],
      [...two, ex(3, 'squat', { sets: 2 })])).toEqual(['legpress 1x10 | legpress 4x10 | legpress 2x10']);
  });
  it('b, c: swap and own numbers', () => {
    const here = [ex(1, 'squat', { sets: 4, reps_or_duration_seconds: 8, weight_lbs: 135, notes: 'Slow down' }), ex(2, 'push')];
    const later = [ex(1, 'push'), ex(2, 'squat', { sets: 5, reps_or_duration_seconds: 5, rest_seconds: 180, weight_lbs: 185, notes: 'Heavy' })];
    expect(tell('b a swap with a note', here, [swap(1, 'legpress', { notes: 'Easy on the knee' }), { from: 2 }], later))
      .toEqual(['push 3x10 | legpress 5x5 /180 "Easy on the knee"']);
    expect(tell('c sets, count, rest, note, weight each on their own', here,
      [{ from: 1, sets: 5, reps_or_duration_seconds: 6, rest_seconds: 120, weight_lbs: 145, notes: 'Up fast' }, { from: 2 }],
      [ex(1, 'squat', { sets: 4, reps_or_duration_seconds: 7, weight_lbs: 135 })],
      [ex(1, 'squat', { sets: 3, reps_or_duration_seconds: 8, rest_seconds: 180, weight_lbs: 150, notes: 'Slow down' })]))
      .toEqual(['squat 5x7 /120 @145', 'squat 3x6 /180 @150 "Up fast"']);
  });
  it('d: rounds', () => {
    const g = { superset_group_id: 'g' };
    const here = [ex(1, 'push', g), ex(2, 'row', g)];
    expect(tell('d rounds 3 to 4', here, [{ from: 1, sets: 4 }, { from: 2, sets: 4 }],
      [ex(1, 'push', { ...g, reps_or_duration_seconds: 12 }), ex(2, 'row', g)],
      [ex(1, 'push', { ...g, sets: 5 }), ex(2, 'row', { ...g, sets: 5 })],
      [ex(1, 'push', g), ex(2, 'row', { ...g, sets: 4 })])).toEqual(['push 4x12 (g) | row 4x10 (g)', 'STAYS', 'STAYS']);
  });
  it('e, i: removal, one left alone, never empty', () => {
    const here = [ex(1, 'squat'), ex(2, 'row')];
    const g = { superset_group_id: 'g' };
    expect(tell('e and i squat taken off', here, [{ from: 2 }],
      [ex(1, 'plank'), ex(2, 'squat', g), ex(3, 'curl', { ...g, sets: 2 })], [ex(1, 'squat', { sets: 5 })]))
      .toEqual(['plank 3x10 | curl 2x10', 'STAYS']);
  });
  it('f: added', () => {
    const here = [ex(1, 'squat'), ex(2, 'row')];
    const g = { superset_group_id: 'g' };
    expect(tell('f added at the end, behind row', here, [{ from: 1 }, { from: 2 }, add('curl')],
      [ex(1, 'row', g), ex(2, 'push', g), ex(3, 'plank')], [ex(1, 'squat'), ex(2, 'plank')], [ex(1, 'curl', { sets: 5 }), ex(2, 'row')]))
      .toEqual(['row 3x10 (g) | push 3x10 (g) | curl 3x10 /60 | plank 3x10', 'squat 3x10 | plank 3x10 | curl 3x10 /60', 'STAYS']);
    expect(tell('f added first', here, [add('curl'), { from: 1 }, { from: 2 }], [ex(1, 'plank')])).toEqual(['curl 3x10 /60 | plank 3x10']);
  });
  it('g: order', () => {
    const here = [ex(1, 'squat'), ex(2, 'row'), ex(3, 'curl')];
    expect(tell('g curl first', here, [{ from: 3 }, { from: 1 }, { from: 2 }],
      [ex(4, 'squat', { sets: 5 }), ex(5, 'row'), ex(6, 'curl', { sets: 2 })], [ex(1, 'row'), ex(2, 'squat'), ex(3, 'curl')], [ex(1, 'squat'), ex(2, 'row')]))
      .toEqual(['curl 2x10 | squat 5x10 | row 3x10', 'STAYS', 'STAYS']);
  });
});

describe('LO probes: what a coach would not expect', () => {
  it('prints them', () => {
    const wk = (reps: number, w: number) => [ex(1, 'squat', { sets: 4, reps_or_duration_seconds: reps, weight_lbs: w }), ex(2, 'row')];
    const timed = tell('P1 squat swapped for a wall sit counted in seconds', wk(8, 135),
      [swap(1, 'wallsit', { unit: 'seconds', reps_or_duration_seconds: 30 }), { from: 2 }], wk(8, 145), wk(7, 165), wk(6, 185));
    expect(timed).toEqual(['wallsit 4x30s | row 3x10', 'wallsit 4x7 | row 3x10', 'wallsit 4x6 | row 3x10']);
    const back = tell('P1b a timed one swapped for one counted in reps', [ex(1, 'plank', { unit: 'seconds', reps_or_duration_seconds: 30 })],
      [swap(1, 'curl', { unit: 'reps', reps_or_duration_seconds: 12 })], [ex(1, 'plank', { unit: 'seconds', reps_or_duration_seconds: 45 })]);
    expect(back).toEqual(['curl 3x45s']);
    const d = [ex(1, 'squat', { rest_seconds: 60 }), ex(2, 'row')];
    const again = tell('P2 taken off and added again just as it was (the phone adds 3x10, rest 60, at the end)',
      [ex(1, 'row'), ex(2, 'squat', { rest_seconds: 60 })], [{ from: 1 }, add('squat')],
      [ex(1, 'row'), ex(2, 'squat', { sets: 4, reps_or_duration_seconds: 7, weight_lbs: 165, notes: 'Slow down' })]);
    expect(again).toEqual(['row 3x10 | squat 3x10 /60']);
    tell('P2b taken off and added again at the end to move it', d, [{ from: 2 }, add('squat')],
      [ex(1, 'squat', { sets: 5, reps_or_duration_seconds: 5, weight_lbs: 185 }), ex(2, 'row')]);
    const g = { superset_group_id: 'g' };
    tell('P3 a new order where only the later day has a superset', [ex(1, 'squat'), ex(2, 'row'), ex(3, 'curl')],
      [{ from: 2 }, { from: 1 }, { from: 3 }], [ex(1, 'squat'), ex(2, 'row', g), ex(3, 'curl', g)]);
    tell('P4 a weight given with the swap', wk(8, 135), [swap(1, 'legpress', { weight_lbs: 200 }), { from: 2 }], wk(8, 135), wk(8, 165));
    tell('P5 two here, the warm-up taken off; one there', [ex(1, 'squat', { sets: 1, weight_lbs: 95 }), ex(2, 'squat', { sets: 4, weight_lbs: 185 }), ex(3, 'row')],
      [{ from: 2 }, { from: 3 }], [ex(1, 'squat', { sets: 4, weight_lbs: 205 }), ex(2, 'row')]);
    tell('P6 swapped back by hand: the phone sends the first weight of this day', [ex(1, 'legpress', { sets: 4 })],
      [swap(1, 'squat', { weight_lbs: 135, notes: 'Slow down' })], [ex(1, 'legpress', { sets: 4 })]);
    tell('P7 sets 3 to 4 on this day before, now 4 to 5 for all', [ex(1, 'squat', { sets: 4 })], [{ from: 1, sets: 5 }], [ex(1, 'squat')]);
  });
});

/** A second model of the rules, written from the order's text alone. */
function model(here: R[], placed: any[], there: R[]): any[] | null {
  const key = (r: R) => E().keyOf(r.exercise_external_id);
  const note = (n: string | null) => (n ?? '').trim() || null;
  const byKey: Record<string, any[]> = {};
  for (const h of here) (byKey[key(h)] ??= []).push({ h, a: placed.find((p) => p.from === h.order) });
  const count: Record<string, number> = {};
  const work = there.map((t) => {
    const k = key(t);
    const n = (count[k] = (count[k] ?? 0) + 1);
    const mates = byKey[k] ?? [];
    let mate = mates[n - 1];
    if (!mate && mates.length && mates.every((m) => !m.a || key(m.a) !== k)) mate = mates[mates.length - 1];
    return { t, k, mate, out: { ...t, from: t.order } as any, gone: false, swapped: false };
  });
  // rounds
  const wish = work.map(({ t, mate }) => (mate?.a && mate.h.sets === t.sets ? mate.a.sets : t.sets));
  work.forEach((w, i) => {
    const g = w.t.superset_group_id;
    if (!g) return void (w.out.sets = wish[i]);
    const all = work.map((x, n) => ({ x, n })).filter(({ x }) => x.t.superset_group_id === g);
    const same = all.every(({ x }) => x.t.sets === w.t.sets);
    const others = [...new Set(all.map(({ n }) => wish[n]).filter((s) => s !== w.t.sets))];
    if (same && others.length === 1) w.out.sets = others[0];
  });
  for (const w of work) {
    if (!w.mate) continue;
    const { h, a } = w.mate;
    if (!a) {
      w.gone = true;
      continue;
    }
    w.swapped = key(a) !== w.k;
    if (w.t.reps_or_duration_seconds === h.reps_or_duration_seconds && w.t.unit === h.unit)
      Object.assign(w.out, { reps_or_duration_seconds: a.reps_or_duration_seconds, unit: a.unit });
    if (w.t.rest_seconds === h.rest_seconds) w.out.rest_seconds = a.rest_seconds;
    if (w.t.weight_lbs === h.weight_lbs) w.out.weight_lbs = a.weight_lbs;
    else if (w.swapped) w.out.weight_lbs = null;
    if (w.swapped) Object.assign(w.out, { exercise_external_id: a.exercise_external_id, notes: a.notes, alternative_external_ids: [] });
    else if (note(w.t.notes) === note(h.notes)) w.out.notes = a.notes;
  }
  const staying = new Set(work.filter((w) => !w.gone && !w.swapped).map((w) => w.k));
  const taken: Record<string, string> = {};
  for (const w of work) {
    if (w.gone || !w.swapped) continue;
    const to = key(w.out);
    if (staying.has(to)) w.gone = true;
    else if (taken[to] && taken[to] !== w.k) w.gone = true;
    else taken[to] = w.k;
  }
  let left = work.filter((w) => !w.gone);
  if (there.length === here.length && there.every((t, i) => key(t) === key(here[i])))
    left = [...left].sort((x, y) => placed.indexOf(x.mate.a) - placed.indexOf(y.mate.a));
  const out = left.map((w) => w.out);
  placed.forEach((p, i) => {
    if (p.from !== null || out.some((o) => key(o) === key(p))) return;
    let at = 0;
    if (i > 0) {
      const before = placed[i - 1];
      const own = left.find((w) => w.mate?.a === before);
      const passed = work.some((w) => w.mate?.a === before);
      let n = own ? out.indexOf(own.out) : -1;
      if (n < 0 && (before.from === null || passed)) n = out.findIndex((o) => key(o) === key(before));
      at = n < 0 ? out.length : n + 1;
      while (at > 0 && out[at] && out[at - 1].superset_group_id && out[at].superset_group_id === out[at - 1].superset_group_id) at++;
    }
    out.splice(at, 0, { ...p });
  });
  if (out.length === 0) return null;
  const F = ['sets', 'reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds'];
  const nothing = out.length === there.length && there.every((t, i) =>
    out[i].from === t.order && key(out[i]) === key(t) && F.every((f) => out[i][f] === t[f]) && note(out[i].notes) === note(t.notes));
  if (nothing) return null;
  return out.map((o, i) => {
    const g = o.superset_group_id;
    const near = out[i - 1]?.superset_group_id === g || out[i + 1]?.superset_group_id === g;
    return { ...o, superset_group_id: near ? g : null };
  });
}

const rng = (seed: number) => {
  let last = seed;
  const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
  return { r, pick: <X>(...from: X[]): X => from[Math.floor(r() * from.length)] };
};
/** Neighbours in a superset, as the builder makes them, some of three. */
const randomDay = ({ r, pick }: ReturnType<typeof rng>, names: string[], twice = true): R[] => {
  const n = 1 + Math.floor(r() * 6);
  const rows: R[] = [];
  const left = [...names];
  for (let i = 0; i < n && left.length; i++) {
    const at = Math.floor(r() * left.length);
    const name = left[at];
    if (!twice || r() < 0.8) left.splice(at, 1);
    rows.push(ex(i * 2 + 1, name, {
      sets: pick(3, 4), reps_or_duration_seconds: pick(8, 10), unit: r() < 0.15 ? 'seconds' : 'reps',
      weight_lbs: pick(null, 60, 135), rest_seconds: pick(60, 90), notes: pick(null, null, 'Slow'), alternative_external_ids: pick([], ['x']),
    }));
  }
  for (let i = 0; i + 1 < rows.length; i++)
    if (r() < 0.25) {
      const size = r() < 0.3 ? 3 : 2;
      const sets = rows[i].sets;
      rows.slice(i, i + size).forEach((row) => Object.assign(row, { superset_group_id: `g${i}`, sets: r() < 0.9 ? sets : row.sets }));
      i += size;
    }
  return rows;
};

it('the code and the second model agree on 60,000 random pairs of days', () => {
  const t = rng(1423);
  const seen = { changed: 0, stayed: 0 };
  const differ: string[] = [];
  const names = ['squat', 'back-squat', 'front', 'push', 'row', 'curl', 'plank'];
  for (let n = 0; n < 60000; n++) {
    const here = randomDay(t, names);
    const there = t.r() < 0.35 ? here.map((r) => ({ ...r, sets: t.pick(r.sets, 5), order: r.order + 3 })) : randomDay(t, names);
    let list: any[] = here.filter(() => t.r() > 0.15).map((r) => ({
      from: r.order,
      ...(t.r() < 0.3 ? { sets: t.pick(3, 4, 5) } : {}),
      ...(t.r() < 0.2 ? { reps_or_duration_seconds: t.pick(8, 10, 12) } : {}),
      ...(t.r() < 0.1 ? { unit: t.pick('reps', 'seconds') } : {}),
      ...(t.r() < 0.2 ? { weight_lbs: t.pick(null, 60, 95) } : {}),
      ...(t.r() < 0.2 ? { notes: t.pick(null, 'Slow', 'Deep') } : {}),
      ...(t.r() < 0.2 ? { rest_seconds: t.pick(60, 90, null) } : {}),
      ...(t.r() < 0.25 ? { exercise_external_id: ID[t.pick(...names)] ?? 'curl' } : {}),
    }));
    if (!list.length || t.r() < 0.3) list.splice(Math.floor(t.r() * (list.length + 1)), 0, add(t.pick(...names, 'dip')));
    if (t.r() < 0.15) list.splice(Math.floor(t.r() * (list.length + 1)), 0, add(t.pick('dip', 'lunge')));
    if (t.r() < 0.3) list = list.map((l) => [t.r(), l] as const).sort((a, b) => a[0] - b[0]).map(([, l]) => l);
    const placed = E().placedRows(here, list);
    const real = C().changeFor(here, placed)(there);
    const mine = model(here, placed, there);
    seen[real ? 'changed' : 'stayed']++;
    if (JSON.stringify(real?.map(show)) !== JSON.stringify(mine?.map(show)) || JSON.stringify(real?.map((r: R) => [r.from, r.alternative_external_ids])) !== JSON.stringify(mine?.map((r: R) => [r.from, r.alternative_external_ids])))
      differ.push(`LO! ${text(here)} => ${text(placed)} ## ${text(there)} real ${text(real)} model ${text(mine)}`);
  }
  lines.push(`LO> model: ${JSON.stringify(seen)}, differ ${differ.length}`, ...differ.slice(0, 15));
  expect(Math.min(seen.changed, seen.stayed)).toBeGreaterThan(1000);
  expect(differ.length).toBe(0);
});

/** The steps the phone of today lets a coach make (planDraft.ts of phone main), as plain moves over rows. */
const blocks = (rows: any[]) => {
  const out: any[][] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && r.group && last[0].group === r.group) last.push(r);
    else out.push([r]);
  }
  return out;
};
const regroup = (rows: any[], read: Map<number, R>) => {
  const g = rows.map((r) => (r.from === null ? null : read.get(r.from)!.superset_group_id));
  return rows.map((r, i) => ({ ...r, group: g[i] && (g[i] === g[i - 1] || g[i] === g[i + 1]) ? g[i] : null }));
};
function phoneSteps(t: ReturnType<typeof rng>, here: R[], names: string[]): any[] {
  const read = new Map(here.map((r) => [r.order, r]));
  let rows: any[] = regroup(here.map((r) => ({ from: r.order, sent: {}, id: r.exercise_external_id, sets: r.sets })), read);
  const steps = 1 + Math.floor(t.r() * 3);
  for (let s = 0; s < steps; s++) {
    const row = t.pick(...rows);
    const what = t.r();
    if (what < 0.3) {
      const field: any = t.pick<object>({ reps_or_duration_seconds: 12 }, { rest_seconds: 120 }, { weight_lbs: 77.5 }, { notes: 'Deep' }, { unit: 'seconds', reps_or_duration_seconds: 40 });
      row.sent = { ...row.sent, ...field };
    } else if (what < 0.5) {
      const block = blocks(rows).find((b) => b.includes(row))!;
      block.forEach((r) => (r.sets = 6));
    } else if (what < 0.65) {
      row.id = ID[t.pick(...names)] ?? 'curl';
      const { weight_lbs: _w, notes: _n, ...keep } = row.sent;
      row.sent = keep;
    } else if (what < 0.75) {
      if (rows.length > 1) rows = rows.filter((r) => r !== row);
    } else if (what < 0.87) {
      rows = [...rows, { from: null, sent: {}, id: t.pick('dip', 'lunge', 'hinge'), sets: 3 }];
    } else {
      const all = blocks(rows);
      const at = all.findIndex((b) => b.includes(row));
      const [block, by] = [all[at], t.pick(-1, 1)];
      const inside = block.indexOf(row);
      if (block[inside + by]) [block[inside], block[inside + by]] = [block[inside + by], block[inside]];
      else if (all[at + by]) [all[at], all[at + by]] = [all[at + by], block];
      rows = all.flat();
    }
    rows = regroup(rows, read);
  }
  return rows.map(({ from, sent, id, sets }) => {
    if (from === null) return { ...add(nameOf(id)), sets, ...sent };
    const old = read.get(from)!;
    return { from, ...sent, ...(id === old.exercise_external_id ? {} : { exercise_external_id: id }), ...(sets === old.sets ? {} : { sets }) };
  });
}
it('the phone\'s own steps: a later day that is the very same gets what the edited day gets', () => {
  const t = rng(77);
  const names = ['squat', 'front', 'push', 'row', 'curl', 'plank', 'press'];
  const seen = { same: 0, twice: 0, uneven: 0, unevenDiffer: 0 };
  const uneven = (rows: R[]) => rows.some((r) => r.superset_group_id && rows.some((o) => o.superset_group_id === r.superset_group_id && o.sets !== r.sets));
  const differ: string[] = [];
  for (let n = 0; n < 40000; n++) {
    const here = randomDay(t, names, false);
    const list = phoneSteps(t, here, names);
    const placed = E().placedRows(here, list);
    const mine = E().aloneIsNormal(placed);
    const keys = mine.map((r: R) => E().keyOf(r.exercise_external_id));
    if (new Set(keys).size !== keys.length) {
      seen.twice++;
      continue;
    }
    seen.same++;
    const want = E().leavesAll(here, placed) ? null : mine;
    const got = C().changeFor(here, placed)(here);
    if (uneven(here)) {
      seen.uneven++;
      if (text(want) !== text(got)) seen.unevenDiffer++;
      continue;
    }
    if (text(want) !== text(got)) differ.push(`LO! ${text(here)} => ${text(want)} ## got ${text(got)}`);
  }
  lines.push(`LO> phone steps: ${JSON.stringify(seen)}, differ ${differ.length}`, ...differ.slice(0, 15));
  expect(differ.length).toBe(0);
});
