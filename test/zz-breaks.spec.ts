// Throwaway, never merged: each changed line undone once, in place, and the suites of this change run on it.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
jest.setTimeout(1_300_000);
const R = 'src/roman/context/roman-client-context.renderer.ts';
const S = 'src/roman/context/roman-client-context.service.ts';
const BREAKS: [string, string, string, string][] = [
  ['row: seconds told as reps and the other way', S, "...(e.unit === 'seconds'", "...(e.unit !== 'seconds'"],
  ['row: always reps', S, "...(e.unit === 'seconds'", "...(e.unit === null"],
  ['row: always seconds', S, "...(e.unit === 'seconds'", "...(e.unit !== null"],
  ['row: a timed one says both', S, '? { seconds: e.reps_or_duration_seconds }', '? { seconds: e.reps_or_duration_seconds, reps: e.reps_or_duration_seconds }'],
  ['row: a timed one says neither', S, '? { seconds: e.reps_or_duration_seconds }', '? {}'],
  ['row: a counted one says neither', S, ': { reps: e.reps_or_duration_seconds }', ': {}'],
  ['row: the long words beside the short', S, ': { reps: e.reps_or_duration_seconds }', ': { reps: e.reps_or_duration_seconds, unit: e.unit }'],
  ['no step for the next day', R, "  shortDay('next_session'),\n", ''],
  ['no step for today', R, "  shortDay('today_session'),\n", ''],
  ['today goes first', R, "  shortDay('next_session'),\n  shortDay('today_session'),\n", "  shortDay('today_session'),\n  shortDay('next_session'),\n"],
  ['an older part goes before the two days', R, 'for (const s of TRUNCATION_ORDER)', 'for (const s of [TRUNCATION_ORDER[2], ...TRUNCATION_ORDER])'],
  ['today goes back after the older parts', R, 'for (const s of TRUNCATION_ORDER)', 'for (const s of [TRUNCATION_ORDER[0], ...TRUNCATION_ORDER.slice(2, 20), TRUNCATION_ORDER[1], ...TRUNCATION_ORDER.slice(20)])'],
  ['a day of twelve goes back too', R, 'ROMAN_DAY_UNCUT_EXERCISES = 13', 'ROMAN_DAY_UNCUT_EXERCISES = 11'],
  ['a day of thirteen goes back too', R, 'ROMAN_DAY_UNCUT_EXERCISES = 13', 'ROMAN_DAY_UNCUT_EXERCISES = 12'],
  ['a day of nine goes back too', R, 'day.exercises.length <= ROMAN_DAY_UNCUT_EXERCISES', 'day.exercises.length <= ROMAN_DAY_WHOLE_EXERCISES'],
  ['a day of fourteen stays whole', R, 'ROMAN_DAY_UNCUT_EXERCISES = 13', 'ROMAN_DAY_UNCUT_EXERCISES = 14'],
  ['back to nine', R, 'day.exercises.slice(0, ROMAN_DAY_WHOLE_EXERCISES)', 'day.exercises.slice(0, 9)'],
  ['back to thirteen', R, 'day.exercises.slice(0, ROMAN_DAY_WHOLE_EXERCISES)', 'day.exercises.slice(0, ROMAN_DAY_UNCUT_EXERCISES)'],
  ['the two steps have one name', R, 'name: `plan.${name}.exercises.short`', "name: 'plan.next_session.exercises.short'"],
  ['both steps cut the next day', R, 'const day = ctx.plan?.[name];\n    if (!day || day.exercises.length <=', 'const day = ctx.plan?.next_session;\n    if (!day || day.exercises.length <='],
  ['a step says nothing changed', R, 'day.exercises = day.exercises.slice(0, ROMAN_DAY_WHOLE_EXERCISES);\n    return true;', 'day.exercises = day.exercises.slice(0, ROMAN_DAY_WHOLE_EXERCISES);\n    return false;'],
];
const SUITES = ['test/roman/roman-day-exercises.spec.ts', 'test/roman/roman-client-context.spec.ts', 'test/timed-sets-context-be.spec.ts'];
const said: string[] = [];
function run(): string[] {
  const file = `/tmp/brk-${Date.now()}.json`;
  try {
    execFileSync('node', ['node_modules/jest/bin/jest.js', '--ci', '--runInBand', '--json', `--outputFile=${file}`, ...SUITES], { stdio: 'ignore', env: { ...process.env, JEST_WORKER_ID: '' } });
  } catch { /* red is the point */ }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  return [`${r.numPassedTests} green ${r.numFailedTests} red`, ...r.testResults.flatMap((t: any) => [...(t.assertionResults.length ? [] : [`SUITE DIED ${t.name}`]), ...t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title)])];
}
it('each break, and what turns red', () => {
  const [clean, ...none] = run();
  said.push(`unbroken: ${clean} ${none.join(' ; ')}`);
  for (const [name, file, was, now] of BREAKS) {
    const src = readFileSync(file, 'utf8');
    if (src.split(was).length !== 2) { said.push(`${name}: LINE NOT FOUND ONCE`); continue; }
    try {
      writeFileSync(file, src.replace(was, () => now));
      const [count, ...red] = run();
      said.push(`${name}: ${red.length ? 'RED' : 'STAYS GREEN'}, ${count}: ${red.slice(0, 3).join(' ; ').slice(0, 330)}`);
    } finally { writeFileSync(file, src); }
  }
});
// Each word of the outcome is a named test of its own, so that the lane's short print shows it.
afterAll(() => process.stdout.write(`\n${said.map((s) => `● BRK| ${s}`).join('\n')}\n`));
