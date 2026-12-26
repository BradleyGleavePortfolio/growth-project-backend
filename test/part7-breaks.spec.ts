/** Throwaway: each changed line undone once, the tests of the change run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const [LATER, EDITS] = ['plan-day-later', 'plan-day-edits'].map((f) => `src/workout-builder/${f}.ts`);
const ARGS: string[] = ['test/plan-day-later.spec.ts', 'test/plan-day-later-swap-back.spec.ts', 'test/plan-day-later-swap-back-more.spec.ts', '-t', '^(?!random)'];
const UNDONE: [string, string, string, string][] = [
  ["p1 an added one has its own place", LATER, "?.row ?? r;", "?.row as PlacedRow;"],
  ["p2 one that is not there", LATER, "      if (placed.includes(own)) return placed.indexOf(own);\n", "      return placed.indexOf(own);\n"],
  ["p4 what that day had more of it is its own", LATER, ">= times(listed) + more) continue;", ">= times(listed)) continue;"],
  ["p5 only when this day had it too", LATER, "const more = before && Math.max(0, times(keys) - before);", "const more = Math.max(0, times(keys) - before);"],
  ["p6 fewer there than here", LATER, "before && Math.max(0, times(keys) - before)", "before && times(keys) - before"],
  ["p7 only one that is added", LATER, "if (r.from === null) {", "if (r.from === null || r.from > 0) {"],
  ["p8 the row itself, not a copy", LATER, "placed.splice(at, 0, r);", "placed.splice(at, 0, { ...r });"],
  ["p9 no more often than on this day", LATER, "        if (times(placed.map(keyOfRow)) >= times(listed) + more) continue;\n", ""],
  ["p10 what stands there counts first", LATER, "times(placed.map(keyOfRow)) >=", "0 >="],
  ["p11 behind the one before it, where one does not come", LATER, "times(listed) + more) continue;", "times(listed) + more) {\n          last = r;\n          continue;\n        }"],
  ["p12 behind the one it stands behind", LATER, "      last = r;\n", ""],
  ["q1 only after a swap", LATER, "swapped ? givenAs(edits, from) : undefined", "givenAs(edits, from)"],
  ["q2 only the exercise first given", LATER, "own && keyOfRow(own) === keyOfRow(rest)", "own"],
  ["q3 only where it fits", LATER, "fits(own, rest) ? own.weight_lbs : null", "own.weight_lbs"],
  ["q4 its own, not the one of this day", LATER, "        rest.weight_lbs = fits(own, rest) ? own.weight_lbs : null;\n", ""],
  ["q5 by the number it was first given", EDITS, "edits?.first.find((r) => r.order === originOf(edits, order))", "edits?.first.find((r) => r.order === order)"],
  ["r1 a day that reads the same", LATER, "const asItWas = dayText(later, null) === dayText(placed, null);", "const asItWas = placed.length === later.length && placed.every((p, i) => p.from === later[i].order && p.superset_group_id === later[i].superset_group_id && p.weight_lbs === later[i].weight_lbs && p.sets === later[i].sets && p.reps_or_duration_seconds === later[i].reps_or_duration_seconds && keyOfRow(p) === keyOfRow(later[i]));"]
];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...ARGS], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-600), types: /error TS\d+.*/.exec(all)?.[0] };
};
it('every one of them is found by a named case', () => {
  const [lines, alive]: string[][] = [[], []];
  const clean = run();
  process.stdout.write(`\nKILL| as it is: ${clean.ok} ${clean.tests}\n`);
  for (const [name, file, from, to] of UNDONE) {
    const real = readFileSync(file, 'utf8');
    if (real.split(from).length !== 2) { process.stdout.write(`\nKILL| ${name}: NOT ONE PLACE (${real.split(from).length - 1})\n`); alive.push(name); continue; }
    let got: ReturnType<typeof run>;
    try {
      writeFileSync(file, real.replace(from, () => to));
      got = run();
    } finally {
      writeFileSync(file, real);
    }
    if (got.ok || got.types || got.red.length === 0) alive.push(name);
    process.stdout.write(`\nKILL| ${name}: ${got.ok ? 'ALIVE' : 'red'} ${got.tests} ${got.types ?? ''} ${got.red.join(' || ')}\n`);
  }
  expect(clean.ok).toBe(true);
  expect(alive).toEqual([]);
}, 1_500_000);
