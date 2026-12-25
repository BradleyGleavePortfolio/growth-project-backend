/** Throwaway, fix round 1 of growth-project-backend#1423: each new condition undone once, the tests of the change run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const FILE = 'src/workout-builder/plan-day-later.ts';
const UNDONE: [string, string, string][] = [
  ['1 counting: only what came of the same old one stays', 'same.length < onThisDay || same', 'same'],
  ['2 counting: any number once this day has two', 'same.length < onThisDay ||', 'onThisDay > 1 ||'],
  ['3 counting: one too many', 'same.length < onThisDay', 'same.length <= onThisDay'],
  ['4 the old one stood as often before', ' || same.every((other) => other.was === was)', ''],
  ['5 one that went off counts too', 'if (stays) cameFrom', 'cameFrom'],
  ['6 the unit of a swap', '(swapped && unit !== before.unit) || had(', 'had('],
  ['7 the count of every swap', '(swapped && unit !== before.unit)', 'swapped'],
  ['8 another unit without a swap', '(swapped && unit !== before.unit)', 'unit !== before.unit'],
  ['9 the weight of a swap: only over the old one', "swapped || had('weight_lbs')", "had('weight_lbs')"],
  ['10 taken off and added again: not the same one', 'const list = withMoved(standing, sent);', 'const list = sent;'],
  ['11 also one that stands here is moved', 'const at = r.from === null ? off', 'const at = r.from !== undefined ? off'],
  ['12 any one taken off', '(s) => keyOfRow(s) === keyOfRow(r)', '() => true'],
  ['13 one taken off, moved twice', 'off.splice(at, 1)[0].order', 'off[at].order'],
  ['14 one that stands counts as taken off', 'standing.filter((s) => !placed.some((r) => r.from === s.order))', '[...standing]'],
];
const run = () => {
  const args = ['jest', '--ci', '--runInBand', 'test/plan-day-later.spec.ts', 'test/plan-day-later-swap-back.spec.ts'];
  const r = spawnSync('npx', args, { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-400), types: /error TS\d+.*/.exec(all)?.[0] };
};
it('every one of them is found by a named case', () => {
  const lines: string[] = [];
  const alive: string[] = [];
  const clean = run();
  lines.push(`as it is: ${clean.ok} ${clean.tests}`);
  for (const [name, from, to] of UNDONE) {
    const real = readFileSync(FILE, 'utf8');
    if (real.split(from).length !== 2) { lines.push(`${name}: NOT ONE PLACE (${real.split(from).length - 1})`); alive.push(name); continue; }
    let got: ReturnType<typeof run>;
    try {
      writeFileSync(FILE, real.replace(from, () => to));
      got = run();
    } finally {
      writeFileSync(FILE, real);
    }
    const named = got.red.filter((t) => !t.startsWith('random days'));
    if (got.ok || got.types || named.length === 0) alive.push(name);
    lines.push(`${name}: ${got.ok ? 'ALIVE' : 'red'} ${got.tests} ${got.types ?? ''} ${got.red.length - named.length} random, named: ${named.join(' || ')}`);
  }
  process.stdout.write('\n' + lines.map((l) => `KILL| ${l}`).join('\n') + '\n');
  expect(clean.ok).toBe(true);
  expect(alive).toEqual([]);
}, 1_200_000);
