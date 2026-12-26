/** Throwaway, fix round 2 of growth-project-backend#1423: each new condition undone once, the tests of the change run on it. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const FILE = 'src/workout-builder/plan-day-later.ts';
const UNDONE: [string, string, string][] = [
  ['1 what that day had more of', 'onThisDay + more', 'onThisDay'],
  ['2 more: also when this day had none of it', 'const more = before && Math', 'const more = Math'],
  ['3 more: all of them there', 'filter((key) => key === now).length - before)', 'filter((key) => key === now).length)'],
  ['4 more: below 0', 'Math.max(0, keys.filter((key) => key === now).length - before)', '(keys.filter((key) => key === now).length - before)'],
  ['5 a superset of one here', 'const here = aloneIsNormal(standing).map(', 'const here = standing.map('],
  ['6 out of a superset: also one that stood in none here', ' && h.before.superset_group_id !== null', ''],
  ['7 out of a superset: every one of a superset', 'h.after?.superset_group_id === null && ', '!!h.after && '],
  ['8 out of a superset: also where that day has none', ' && later[i].superset_group_id !== null', ''],
  ['9 out of a superset: not at all', '!!by && isOut(by) &&', 'false &&'],
  ['10 only the superset is gone: the day stays', ' && !left.includes(true)', ''],
  ['11 between two that stay', 'last + 0.5 : i', 'i : i'],
  ['12 the first of three goes behind them too', 'left[i] && first < i && i < last', 'left[i] && i < last'],
  ['13 both of a pair', 'left[i] && first < i && i < last', 'left[i] && first < i'],
  ['14 the rounds with the one that left', 'roundsOf(day, guide)', 'roundsOf(later, guide)'],
  ['15 no weight fits every count', '!given.weight_lbs ||\n  (', '('],
  ['16 the unit of a weight', 'given.unit === count.unit &&', 'true &&'],
  ['17 no higher at all', '* 1.25', '* 1'],
  ['18 a half higher', '* 1.25', '* 1.5'],
  ['19 under a quarter', 'count.reps_or_duration_seconds <= given', 'count.reps_or_duration_seconds < given'],
  ['20 none on both days', '(!there && !here) || ', ''],
  ['21 none is under a load', '(there !== null && here !== null && there >= here)', '(there ?? 0) >= (here ?? 0)'],
  ['22 only the same weight', 'there >= here', 'there === here'],
  ['23 a lighter one too', ' && there >= here', ''],
  ['24 0 lb after a swap', '!after.weight_lbs || noLighter', 'noLighter'],
  ['25 the other one is not asked', "had('weight_lbs') ? [after, row] : [row, after]", "had('weight_lbs') ? [after] : [row]"],
  ['26 the edited day first', "had('weight_lbs') ? [after, row] : [row, after]", '[after, row]'],
  ['27 its own first', "had('weight_lbs') ? [after, row] : [row, after]", '[row, after]'],
  ['28 a swap as every other', 'if (swapped) weights = comes ? [after] : [];', ''],
  ['29 the count the row had', 'fits(given, count)', 'fits(given, row)'],
  ['31 the lighter one of its own: not at all', ' || (given === row && stays)', ''],
  ['32 its own weight always stays', 'given === row && stays', 'given === row'],
  ['33 the lighter of the two for the new weight too', 'given === row && stays', 'stays'],
  ['34 the heavier one stays', "(row.weight_lbs ?? 0) <= (after.weight_lbs ?? 0)", "(row.weight_lbs ?? 0) >= (after.weight_lbs ?? 0)"],
  ['30 the first taken off is the first added', 'off.findIndex(', "(off as any).findLastIndex("],
];
const SPECS = ['test/plan-day-later.spec.ts', 'test/plan-day-later-swap-back.spec.ts', 'test/plan-day-later-swap-back-more.spec.ts', 'test/plan-day-later-light-day.spec.ts', 'test/plan-day-later-own-weight.spec.ts'];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...SPECS], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-400) };
};
it('every one of them is found by a named case', () => {
  const lines: string[] = [];
  const alive: string[] = [];
  const clean = run();
  lines.push(`as it is: ${clean.ok} ${clean.tests}`);
  for (const [name, from, to] of UNDONE) {
    const real = readFileSync(FILE, 'utf8');
    if (real.split(from).length !== 2) {
      lines.push(`${name}: NOT ONE PLACE (${real.split(from).length - 1})`);
      alive.push(name);
      continue;
    }
    let got: ReturnType<typeof run>;
    try {
      writeFileSync(FILE, real.replace(from, () => to));
      got = run();
    } finally {
      writeFileSync(FILE, real);
    }
    const named = got.red.filter((t) => !t.startsWith('random days'));
    if (got.ok || named.length === 0) alive.push(name);
    lines.push(`${name}: ${got.ok ? 'ALIVE' : 'red'} ${got.tests} random ${got.red.length - named.length}, named: ${named.join(' || ')}`);
  }
  process.stdout.write('\n' + lines.map((l) => `KILL| ${l}`).join('\n') + '\n');
  expect(clean.ok).toBe(true);
  expect(alive).toEqual([]);
}, 1_500_000);

/** Red first: the tests of this round on the code of the head before it. */
it('the tests of the change on the code before this round are red', () => {
  const real = readFileSync(FILE, 'utf8');
  try {
    writeFileSync(FILE, readFileSync('test/fix2-1423-old-later.txt', 'utf8'));
    const got = run();
    process.stdout.write(`\n${[got.tests, ...got.red].map((l) => `RED| ${l}`).join('\n')}\n`);
    expect(got.ok).toBe(false);
  } finally {
    writeFileSync(FILE, real);
  }
}, 300_000);

/** The control: the same twins and sign-up programs on the code before this round have to be red, or they say nothing. */
it('the twins on the code before this round', () => {
  const real = readFileSync(FILE, 'utf8');
  try {
    writeFileSync(FILE, readFileSync('test/fix2-1423-old-later.txt', 'utf8'));
    const r = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/fix2-1423-twins.spec.ts'], { encoding: 'utf8', timeout: 400_000, env: { ...process.env, FORCE_COLOR: '0' } });
    const said = r.stdout.split('\n').filter((l) => /^FIX2\| (random|sign-up|OFF|LOST|WEIGHT|LIGHTER|UP|GONE)/.test(l));
    process.stdout.write('\n' + said.map((l) => `OLD| ${l.slice(0, 1500)}`).join('\n') + '\n');
    expect(r.status).not.toBe(0);
  } finally {
    writeFileSync(FILE, real);
  }
}, 600_000);
