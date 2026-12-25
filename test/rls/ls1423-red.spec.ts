/** LS lens, growth-project-backend#1423: the pull request's live tests on main's code (red proof). */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const LATER = 'src/workout-builder/plan-day-later.ts';
const MAIN = ['src/notifications/notifications.service.ts', 'src/workout-builder/plan-day-edits.ts', 'src/workout-builder/plan-days.dto.ts', 'src/workout-builder/plan-days.service.ts'];
it('runs', () => {
  const out: string[] = [];
  const change: Record<string, string> = { ...Object.fromEntries(MAIN.map((f) => [f, readFileSync(`test/ls1423-main/${f.split('/').pop()}.txt`, 'utf8')])), [LATER]: 'export {};\n' };
  const real = Object.fromEntries(Object.keys(change).map((f) => [f, readFileSync(f, 'utf8')]));
  try {
    for (const [f, text] of Object.entries(change)) writeFileSync(f, text);
    for (const spec of ['test/rls/plan-days-save-be.spec.ts', 'test/rls/plan-days-read-be.spec.ts']) {
      const r = spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', spec, '--runInBand', '--testTimeout=60000'], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, FORCE_COLOR: '0' } });
      const all = `${r.stdout}\n${r.stderr}`;
      out.push(`${spec}: ${/^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-500)} ${/error TS\d+.*/.exec(all)?.[0] ?? ''}`);
      for (const m of new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((x) => x[1]))) out.push(`    red: ${m}`);
    }
  } finally {
    for (const [f, text] of Object.entries(real)) writeFileSync(f, text);
  }
  process.stdout.write('\n' + out.map((l) => `LS| ${l}`).join('\n') + '\n');
}, 900_000);
