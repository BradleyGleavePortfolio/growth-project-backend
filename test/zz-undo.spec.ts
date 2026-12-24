/** Throwaway: undoes one line at a time and runs the covering suites. Never merged. */
import { execSync } from 'child_process';
import { readFileSync, writeFileSync, writeSync } from 'fs';
const [P, W, N] = ['src/notifications/push/', 'src/workout-builder/', 'src/workout-builder/workout-change-notice.ts'];
const TELL = 'test/plan-days-tell-be.spec.ts';
const LISTS = 'src/notifications/__tests__/sender-registry.spec.ts test/dunning-kind-fix-notification-kinds.spec.ts test/fr-1192-send-time-rechecks.spec.ts';
const UNDO: [string, string, string, string, string?][] = [
  ['save: a repeated key counts', W + 'plan-days.service.ts', 'return answer(a, [id]);', 'return answer(a, [id], dayText(day.rows, day.note));'],
  ['save: no change counts', W + 'plan-days.service.ts', 'return answer(a, []);', 'return answer(a, [], dayText(day.rows, day.note));'],
  ['name: only one (copy)', W + 'program-name.ts', 'while (own', 'if (own'],
  ['name: an empty one', W + 'program-name.ts', 'return own.trim() ? own : name;', 'return own;'],
  ['kind: on the workout reminder switches', P + 'push-preferences.ts', "kind.startsWith('workout_assigned')", '/^workout_(assigned|updated)/.test(kind)'],
];
it('each undone line turns a case red', () => {
  const left: string[] = [];
  for (const [what, file, from, to, suites = TELL] of UNDO) {
    const text = readFileSync(file, 'utf8');
    const parts = text.split(from);
    if (parts.length !== 2) {
      writeSync(1, `● UNDO ${what}: NOT APPLIED (${parts.length - 1} places)\n`);
      left.push(what);
      continue;
    }
    writeFileSync(file, parts.join(to));
    try {
      execSync(`npx jest --ci --runInBand --json --outputFile=/tmp/undo.json ${suites}`, { stdio: 'pipe' });
    } catch {
      /* red */
    }
    writeFileSync(file, text);
    const out = JSON.parse(readFileSync('/tmp/undo.json', 'utf8'));
    const red = out.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.fullName.slice(0, 90)));
    const broken = out.testResults.filter((s: any) => s.status === 'failed' && !s.assertionResults.length).map((s: any) => s.message.slice(0, 300).replace(/\s+/g, ' '));
    if (!red.length || broken.length) left.push(what);
    writeSync(1, `● UNDO ${what}: ${red.length} red of ${out.numTotalTests}${broken.length ? ' DID NOT COMPILE ' + broken[0] : ''} | ${red.slice(0, 3).join(' | ')}\n`);
  }
  expect(left).toEqual([]);
}, 1_300_000);
