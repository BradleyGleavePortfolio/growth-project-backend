// Throwaway, never merged: each changed line undone once, in place, and the suites of this change run on it.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
jest.setTimeout(1_300_000);
const S = 'src/roman/context/roman-client-context.service.ts';
const R = 'src/roman/context/roman-client-context.renderer.ts';
const BREAKS: [string, string, string, string][] = [
  ['S1 skipped_at not read', S, '              skipped_at: true,\n', ''],
  ['S2 archived rows counted', S, '_count: { select: { exercises: { where: { archived_at: null } } } }', '_count: { select: { exercises: true } }'],
  ['S3 live plan read to 8', S, 'take: ROMAN_CTX_LIMITS.day_exercises', 'take: 8'],
  ['S4 25 listed', S, 'day_exercises: 24', 'day_exercises: 25'],
  ['S5 nine whole', S, 'day_whole_exercises: ROMAN_DAY_WHOLE_EXERCISES', 'day_whole_exercises: ROMAN_DAY_WHOLE_EXERCISES + 1'],
  ['S6 frozen copy not cut', S, 'rawExercises: out.slice(0, ROMAN_CTX_LIMITS.day_exercises)', 'rawExercises: out'],
  ['S7 broken frozen rows counted', S, 'exerciseCount: out.length', 'exerciseCount: snap.length'],
  ['S8 live count is what is listed', S, 'exerciseCount: _count.exercises', 'exerciseCount: exercises.length'],
  ['S9 a left-out workout is open', S, ' && !a.skipped_at', ''],
  ['S9b a done workout is open', S, '!a.completed_at && !a.skipped_at', '!a.skipped_at'],
  ['S10 today is any open day', S, 'dayOf(a.scheduled_for) === today) ?? null', 'dayOf(a.scheduled_for) >= today) ?? null'],
  ['S11 next may be today', S, 'dayOf(a.scheduled_for) > today) ?? null', 'dayOf(a.scheduled_for) >= today) ?? null'],
  ['S12 the next day gets the rows of today', S, '...rawExercisesOf(nextRow)', '...rawExercisesOf(todayRow ?? nextRow)'],
  ['S13 today gets the rows of the next day', S, '...rawExercisesOf(todayRow)', '...rawExercisesOf(nextRow ?? todayRow)'],
  ['S14 every cue', S, 'i < ROMAN_CTX_LIMITS.day_whole_exercises ? clamp(e.notes, 80) : null', 'clamp(e.notes, 80)'],
  ['S15 the count is what is listed', S, 'exercise_count: p.exerciseCount', 'exercise_count: p.rawExercises.length'],
  ['R1 no first step', R, 'if (!next || next.exercises.length <= ROMAN_DAY_WHOLE_EXERCISES) return false;', 'if (next || !next) return false;'],
  ['R2 first step at eight too', R, 'next.exercises.length <= ROMAN_DAY_WHOLE_EXERCISES', 'next.exercises.length < ROMAN_DAY_WHOLE_EXERCISES'],
  ['R3 the next day back to seven', R, 'next.exercises.slice(0, ROMAN_DAY_WHOLE_EXERCISES)', 'next.exercises.slice(0, 7)'],
  ['R4 the first step comes last', R, 'for (const s of TRUNCATION_ORDER)', 'for (const s of [...TRUNCATION_ORDER.slice(1), TRUNCATION_ORDER[0]])'],
  ['R5 the first step has no name in truncated', R, "name: 'plan.next_session.exercises.short'", "name: 'x'"],
  ['R6 today keeps its cues', R, 'for (const e of cued) e.cue = null;', ''],
  ['R7 the next day keeps its list', R, 'if (next) next.exercises = [];', ''],
  ['R8 the short step says nothing changed', R, 'const changed = cued.length > 0 || !!next?.exercises.length;', 'const changed = false;'],
  ['R9 the short step has no name in truncated', R, "name: 'plan.session_exercises.short'", "name: 'x'"],
  ['R10 the line also for a whole day', R, 'day.exercises.length >= day.exercise_count', 'day.exercises.length > day.exercise_count'],
  ['R11 no word for an empty list', R, "day.exercises.length ? `only the first ${day.exercises.length}` : 'none'", '`only the first ${day.exercises.length}`'],
  ['R12 the line forgets the next day', R, "(['today_session', 'next_session'] as const).flatMap", "(['today_session'] as const).flatMap"],
  ['R13 the line forgets today', R, "(['today_session', 'next_session'] as const).flatMap", "(['next_session'] as const).flatMap"],
  ['R14 no line', R, 'if (unlisted) lines.push(unlisted);', ''],
  ['R15 the line may guess', R, '; never guess.', '.'],
  ['R16 the line names no Train', R, ' and that Train shows all of it', ''],
];
const SUITES = ['test/roman/roman-day-exercises.spec.ts', 'test/roman/roman-client-context.spec.ts', 'test/roman/roman-context-a2-fixes.spec.ts'];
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
