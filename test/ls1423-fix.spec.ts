/** LS lens, growth-project-backend#1423: the pull request's tests on main's code (red proof), and a one-line fix of B1 tried. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const LATER = 'src/workout-builder/plan-day-later.ts';
const MAIN = ['src/notifications/notifications.service.ts', 'src/workout-builder/plan-day-edits.ts', 'src/workout-builder/plan-days.dto.ts', 'src/workout-builder/plan-days.service.ts'];
const out: string[] = [];
const run = (name: string, change: Record<string, string>, ...specs: string[]) => {
  const real = Object.fromEntries(Object.keys(change).map((f) => [f, readFileSync(f, 'utf8')]));
  try {
    for (const [f, text] of Object.entries(change)) writeFileSync(f, text);
    const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...specs], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, FORCE_COLOR: '0' } });
    const all = `${r.stdout}\n${r.stderr}`;
    out.push(`${name}: ${/^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-500)} ${/error TS\d+.*/.exec(all)?.[0] ?? ''}`);
    for (const m of new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((x) => x[1]))) out.push(`    red: ${m}`);
    for (const m of all.matchAll(/^LS\| (twins .*|random \[.*)$/gm)) out.push(`    ${m[1]}`);
  } finally {
    for (const [f, text] of Object.entries(real)) writeFileSync(f, text);
  }
};
it('runs', () => {
  const own = ['test/plan-day-later.spec.ts', 'test/plan-days-tell-be.spec.ts', 'test/plan-days-tell-holds.spec.ts'];
  run("the PR's tests on main's code", { ...Object.fromEntries(MAIN.map((f) => [f, readFileSync(`test/ls1423-main/${f.split('/').pop()}.txt`, 'utf8')])), [LATER]: 'export {};\n' }, ...own);
  const now = readFileSync(LATER, 'utf8');
  const line = 'return other === key;';
  expect(now.split(line).length).toBe(2);
  const fixed = now.replace(line, 'return other === key || list.filter((l) => keyOfRow(l) === keyOfRow(row)).length > 1;');
  run('one line more', { [LATER]: fixed }, 'test/plan-day-later-swap-back.spec.ts', 'test/ls1423-attack.spec.ts', ...own);
  process.stdout.write('\n' + out.map((l) => `LS| ${l}`).join('\n') + '\n');
}, 900_000);
