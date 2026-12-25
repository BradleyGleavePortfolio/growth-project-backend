/** Throwaway attack of seat LS on b#1414. Never merge. */
import { act, newRow, seeded, seen, server, startList, type R, type Rnd, type Server } from './ls1414/world';
import { diffWorkingCopy, layChanges, storedCopy, type WorkoutBuilderWorkingCopy as Copy } from './ls1414/phoneDiff';

jest.setTimeout(240_000);
beforeAll(() => {
  process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
  process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'ls-1414-attack-secret-0123456789';
});
const strip = (rows: R[]) => rows.map((r) => JSON.parse(JSON.stringify({ ...r, id: undefined })));
/** The same list on both servers, with the same row ids, so one op list fits both. */
const twins = (rnd: Rnd, n: number, gaps: boolean): [Server, Server] => {
  const list = startList(rnd, n, gaps).map((r) => ({ ...r, id: `${(rnd.int(0xffffffff) >>> 0).toString(16).padStart(8, '0')}-0000-4000-8000-${String(rnd.int(1e12)).padStart(12, '0')}` }));
  return [server('head', list), server('main', list)];
};
const outcome = async (s: Server, ops: R[]) => {
  try {
    await s.save(ops);
    return { rows: strip(s.stored()), version: strip(s.versions[s.versions.length - 1].exercises_json as R[]) };
  } catch (e: any) {
    return { status: e.status, message: e.message, response: JSON.stringify(e.getResponse?.() ?? String(e)) };
  }
};
const say = (...a: unknown[]) => process.stdout.write(`LS1414 ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);

describe('LS attack on 1414', () => {
  it('A. 600 saves of the phone without a new row: rows and version are those of main', async () => {
    let saves = 0, reorders = 0, removes = 0;
    for (let seed = 1; saves < 600; seed += 1) {
      const rnd = seeded(seed);
      const [head, main] = twins(rnd, 1 + rnd.int(9), rnd.chance(0.5));
      const was = head.copy();
      let page = was;
      for (let i = 0; i <= rnd.int(5); i += 1) page = act(rnd, page, ['move', 'remove', 'edit', 'note', 'meta']);
      const ops = diffWorkingCopy(was, page);
      if (ops.length === 0) continue;
      saves += 1;
      if (ops.some((o) => o.op === 'reorder')) reorders += 1;
      if (ops.some((o) => o.op === 'remove_exercise')) removes += 1;
      const [a, b] = [await outcome(head, ops), await outcome(main, ops)];
      expect({ seed, ...a }).toEqual({ seed, ...b });
      expect(seen(head.copy())).toEqual(seen(page));
    }
    say('A', { saves, reorders, removes });
  });

  it('B. 3000 lists the dto lets through, without a new row: same rows as main always; another order only by a place an op names', async () => {
    let other = 0, refusedBoth = 0;
    const examples: unknown[] = [];
    for (let seed = 1; seed <= 3000; seed += 1) {
      const rnd = seeded(seed * 7 + 1);
      const [head, main] = twins(rnd, 1 + rnd.int(6), rnd.chance(0.5));
      let ids = head.rows().map((r) => r.id as string);
      const placeOf = new Map(ids.map((id, i) => [id, i + 1]));
      let names = false; // an upsert names a place that is not the row's own, and no reorder comes after it
      const ops: R[] = [];
      for (let i = 0; i <= rnd.int(5); i += 1) {
        const k = rnd.of(['up', 'up', 'rm', 're', 'meta']);
        const id = rnd.of(ids);
        if (k === 'up' && id) {
          const order = rnd.of([1, 2, 3, 99, 2147483647, Number.MAX_SAFE_INTEGER, placeOf.get(id) as number]);
          const { alternative_external_ids: _a, order: _o, ...payload } = newRow(rnd);
          ops.push({ op: 'upsert_exercise', row_id: id, payload: { ...payload, order } });
          if (order !== placeOf.get(id)) names = true;
        }
        if (k === 'rm' && id) { ops.push({ op: 'remove_exercise', row_id: id }); ids = ids.filter((x) => x !== id); }
        if (k === 're') { ids = [...ids].sort(() => rnd.int(3) - 1); ops.push({ op: 'reorder', row_ids: ids }); ids.forEach((x, n) => placeOf.set(x, n + 1)); names = false; }
        if (k === 'meta') ops.push({ op: 'plan_meta', meta: { name: 'x' } });
      }
      if (ops.length === 0) continue;
      const [a, b] = [await outcome(head, ops), await outcome(main, ops)] as R[];
      if (a.status || b.status) { expect(a).toEqual(b); refusedBoth += 1; continue; }
      const bag = (rows: R[]) => rows.map((r) => JSON.stringify({ ...r, order: 0 })).sort();
      expect(bag(a.rows)).toEqual(bag(b.rows));
      expect(a.rows.map((r: R) => r.order)).toEqual(a.rows.map((_: R, i: number) => i + 1));
      expect(a.version).toEqual(a.rows);
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        expect({ seed, names }).toEqual({ seed, names: true });
        other += 1;
        if (examples.length < 2) examples.push(ops.map((o) => [o.op, (o.row_id ?? '').slice(0, 4), o.payload?.order]));
      }
    }
    say('B', { other, refusedBoth, examples });
  });

  it('C. 1500 walks of the phone with new rows, 8 acts each: after EACH save the stored list is the page, and every Undo gives the version back', async () => {
    let saves = 0, news = 0, undos = 0;
    for (let seed = 1; seed <= 1500; seed += 1) {
      const rnd = seeded(seed * 13 + 5);
      const s = server('head', startList(rnd, rnd.int(8), rnd.chance(0.5)));
      let page = s.copy();
      for (let n = 0; n < 8; n += 1) {
        const was = page;
        for (let i = 0; i <= rnd.int(4); i += 1) page = act(rnd, page, ['swap', 'insert', 'add', 'move', 'remove', 'edit', 'note', 'meta']);
        const ops = diffWorkingCopy(was, page);
        if (ops.length === 0) continue;
        const before = strip(s.stored()).map((r, i) => ({ ...r, order: i + 1 }));
        await s.save(ops);
        saves += 1;
        if (ops.some((o) => o.op === 'upsert_exercise' && !o.row_id)) news += 1;
        expect({ seed, n, rows: seen(s.copy()) }).toEqual({ seed, n, rows: seen(page) });
        // What the phone does after it: it lays what it kept over the copy it reads back. Nothing is left to send.
        const laid = layChanges(s.copy(), [{ base: storedCopy(was, page), mine: page, sent: [] }]);
        expect({ seed, n, rest: diffWorkingCopy(laid.base, laid.mine) }).toEqual({ seed, n, rest: [] });
        page = laid.mine;
        if (rnd.chance(0.3)) {
          await s.undo(s.head() - 1);
          undos += 1;
          expect({ seed, n, rows: strip(s.stored()) }).toEqual({ seed, n, rows: before });
          page = s.copy();
        }
      }
    }
    say('C', { saves, news, undos });
  });

  it('D. 3000 lists the dto lets through, with new rows, equal places, places past the end: no row lost, doubled or changed; the places are kept in the order they name', async () => {
    let refusedBoth = 0, other = 0;
    for (let seed = 1; seed <= 3000; seed += 1) {
      const rnd = seeded(seed * 31 + 9);
      const [head, main] = twins(rnd, rnd.int(6), rnd.chance(0.5));
      let ids = head.rows().map((r) => r.id as string);
      const ops: R[] = [];
      for (let i = 0; i <= rnd.int(8); i += 1) {
        const k = rnd.of(['new', 'new', 'up', 'rm', 're']);
        const { alternative_external_ids: _a, order: _o, ...row } = newRow(rnd);
        const payload = { ...row, order: rnd.of([1, 1, 2, 3, 4, 99, 2147483647, 2147483648, Number.MAX_SAFE_INTEGER]) };
        const id = rnd.of(ids);
        if (k === 'new') ops.push({ op: 'upsert_exercise', payload });
        if (k === 'up' && id) ops.push({ op: 'upsert_exercise', row_id: id, payload });
        if (k === 'rm' && id) { ops.push({ op: 'remove_exercise', row_id: id }); if (rnd.chance(0.95)) ids = ids.filter((x) => x !== id); }
        if (k === 're') { ids = [...ids].reverse(); ops.push({ op: 'reorder', row_ids: ids }); }
      }
      if (ops.length === 0) continue;
      const [a, b] = [await outcome(head, ops), await outcome(main, ops)] as R[];
      if (a.status || b.status || a.response || b.response) { expect(a).toEqual(b); refusedBoth += 1; continue; }
      const bag = (rows: R[]) => rows.map((r) => JSON.stringify({ ...r, order: 0 })).sort();
      expect(bag(a.rows)).toEqual(bag(b.rows));
      expect(a.rows.map((r: R) => r.order)).toEqual(a.rows.map((_: R, i: number) => i + 1));
      expect(a.version).toEqual(a.rows);
      if (JSON.stringify(a) !== JSON.stringify(b)) other += 1;
    }
    say('D', { refusedBoth, other });
  });

  it('E. two phones: the second one gets the 409, reads, lays its change over the plan and saves ONCE; both changes are there and nothing is left to send', async () => {
    let races = 0; const left = { head: 0, main: 0 };
    for (let seed = 1; seed <= 1500; seed += 1) {
      const rnd = seeded(seed * 17 + 3);
      const [head, main] = twins(rnd, 1 + rnd.int(6), rnd.chance(0.5));
      const kinds = ['swap', 'insert', 'add', 'move', 'remove', 'edit', 'note'];
      const start = head.copy();
      let [one, two]: Copy[] = [start, start];
      for (let i = 0; i <= rnd.int(3); i += 1) one = act(rnd, one, kinds);
      for (let i = 0; i <= rnd.int(3); i += 1) two = act(rnd, two, kinds);
      const [first, second] = [diffWorkingCopy(start, one), diffWorkingCopy(start, two)];
      if (first.length === 0 || second.length === 0) continue;
      races += 1;
      for (const [name, s] of [['head', head], ['main', main]] as const) {
        const old = { base_revision_index: s.head(), lock_token: s.token() };
        await s.save(first, old);
        const before = JSON.stringify([s.stored(), s.head()]);
        await expect(s.save(second, old)).rejects.toMatchObject({ status: 409 });
        expect(JSON.stringify([s.stored(), s.head()])).toBe(before);
        const laid = layChanges(s.copy(), [{ base: start, mine: two, sent: [two] }]);
        const ops = diffWorkingCopy(laid.base, laid.mine);
        if (ops.length) await s.save(ops);
        if (name === 'head') expect({ seed, rows: seen(s.copy()) }).toEqual({ seed, rows: seen(laid.mine) });
        if (JSON.stringify(seen(s.copy())) !== JSON.stringify(seen(laid.mine))) left[name] += 1;
        // Every exercise either of them added is there once.
        const has = s.stored().map((r) => r.exercise_external_id);
        const added = [...one.rows, ...two.rows].filter((r) => !r.rowId).map((r) => r.exerciseExternalId);
        for (const x of added) expect({ seed, name, x, times: has.filter((h) => h === x).length }).toEqual({ seed, name, x, times: 1 });
      }
    }
    say('E', { races, savesThatDidNotStoreThePage: left });
  });

  it('F. the answer is lost, or the app ends before it reads back: the next visit adds nothing twice and has nothing to send', async () => {
    let n = 0; const resend = { head: 0, main: 0 };
    for (let seed = 1; seed <= 1500; seed += 1) {
      const rnd = seeded(seed * 19 + 11);
      const [head, main] = twins(rnd, 1 + rnd.int(6), false);
      const start = head.copy();
      let page = start;
      for (let i = 0; i <= rnd.int(3); i += 1) page = act(rnd, page, ['swap', 'insert', 'move', 'remove']);
      const ops = diffWorkingCopy(start, page);
      if (ops.length === 0) continue;
      n += 1;
      for (const [name, s] of [['head', head], ['main', main]] as const) {
        await s.save(ops);
        for (const kept of [{ base: start, mine: page, sent: [page] }, { base: storedCopy(start, page), mine: page, sent: [] }]) {
          const laid = layChanges(s.copy(), [kept]);
          const rest = diffWorkingCopy(laid.base, laid.mine);
          if (rest.length) resend[name] += 1;
          if (name === 'head') expect({ seed, rest }).toEqual({ seed, rest: [] });
        }
      }
    }
    say('F', { n, resend });
  });

  it('G. what a plain insert does that names a place and moves nobody (no phone sends it)', async () => {
    const rnd = seeded(5);
    const s = server('head', ['a', 'b', 'c'].map((x) => ({ ...newRow(rnd), exercise_external_id: x })));
    const { alternative_external_ids: _a, order: _o, ...row } = newRow(rnd);
    await s.save([{ op: 'upsert_exercise', payload: { ...row, exercise_external_id: 'X', order: 2 } }]);
    say('G', s.stored().map((r) => r.exercise_external_id));
    await s.save([{ op: 'reorder', row_ids: s.rows().map((r) => r.id).reverse() }, { op: 'upsert_exercise', payload: { ...row, exercise_external_id: 'Y', order: 1 } }]);
    say('G after a reorder', s.stored().map((r) => r.exercise_external_id));
    const [x] = s.rows();
    await expect(s.save([{ op: 'upsert_exercise', payload: { ...row, exercise_external_id: 'Z', order: 1 } }, { op: 'reorder', row_ids: s.rows().map((r) => r.id) }])).rejects.toMatchObject({ status: 400 });
    expect(s.rows()[0]).toBe(x);
  });

  it('H. the swap takes an exercise that stands there already, the same in every field', async () => {
    const same = { sets: 3, reps_or_duration_seconds: 5, weight_lbs: null, rest_seconds: null, superset_group_id: null, notes: null, unit: 'reps', alternative_external_ids: [] };
    for (const which of ['head', 'main'] as const) {
      const s = server(which, ['bench', 'squat', 'plank'].map((x) => ({ ...same, exercise_external_id: x })));
      const was = s.copy();
      const mine: Copy = { ...was, removed: [was.rows[0].key as string], rows: [{ ...was.rows[1], key: 'new', rowId: undefined }, was.rows[1], was.rows[2]] };
      await s.save(diffWorkingCopy(was, mine));
      const laid = layChanges(s.copy(), [{ base: storedCopy(was, mine), mine, sent: [] }]);
      say('H', which, s.stored().map((r) => r.exercise_external_id), 'rest', diffWorkingCopy(laid.base, laid.mine).map((o) => o.op));
    }
  });
});
