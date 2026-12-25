/** Throwaway: each changed line undone once, the live cases of the change run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const [EDITS, SERVICE, DTO, ROUTE] = ['plan-day-edits', 'plan-days.service', 'plan-days.dto', 'plan-days.controller'].map((f) => `src/workout-builder/${f}.ts`);
const ARGS: string[] = ['--config', 'jest.rls.config.js', '--testTimeout=60000', '--forceExit', 'test/rls/plan-days-save-be.spec.ts', 'test/rls/plan-days-read-be.spec.ts', '-t', 'taken back|in week 2'];
const UNDONE: [string, string, string, string][] = [
  ["d1 at least one id", DTO, "  @ArrayMinSize(1)\n  @ArrayMaxSize(201)", "  @ArrayMaxSize(201)"],
  ["d2 no more than 201", DTO, "  @ArrayMaxSize(201)\n", ""],
  ["d30 the lists in the order asked for", SERVICE, "back: ids.filter(went)", "back"]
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
