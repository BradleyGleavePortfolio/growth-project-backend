/* Review scratch, never merged: takes one part of the change out at a time and names the cases that turn red. */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
const W = 'src/workout-builder/program-week-copy.ts';
const L = 'src/workout-builder/program-library.service.ts';
const A = 'src/workout-builder/workout-builder-autosave.service.ts';
const B = 'src/workout-builder/workout-builder.service.ts';
const M = 'src/ai/gateway/materialisers/edit-workout-plan.materialiser.ts';
const breaks: [string, string, string, string, string][] = [
  ['the lock on the grid', L, 'private editGrid<T>', 'await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PROGRAM_GRID}::int4, hashtext(${programId}))`;', ''],
  ['the check of the version', W, 'export async function undoWeekCopy', '|| program.version !== version', ''],
  ['the check of the made workouts', W, 'export async function undoWeekCopy', 'if (untouched.length !== copy.made.length) return gone();', ''],
  ['the lock on the made workouts', W, 'export async function undoWeekCopy', '\n    FOR UPDATE`', '`'],
  ['autosave into an archived workout', A, 'private async lockPlanAndHead', ' || rows[0].archived_at', ''],
  ['the save into an archived workout', B, 'async setExercises(', ' || planRows[0].archived_at', ''],
  ['a new name for an archived workout', B, 'async updatePlan(', 'where: { id: planId, archived_at: null }', 'where: { id: planId }'],
  ['a draft for an archived workout', M, 'const lockedRows', ' || locked.archived_at', ''],
  ['the swaps of an exercise', W, 'function exerciseOf', 'alternative_external_ids: alternativesOf(e),', 'alternative_external_ids: [] as string[],'],
  ['the coach note of a day', W, 'export function daySourceOf', 'dayNote: plan.day_note,', 'dayNote: null as string | null,'],
  ['the copied week is read from another program too', W, 'export async function writeWeekCopy', 'where: { ...programDaysWhere(program), week_index: from },', 'where: { coach_id: program.coach_id, archived_at: null, week_index: from },'],
];
describe('breaks', () => {
  it.each(breaks)('%s', (name, file, mark, from, to) => {
    const was = readFileSync(file, 'utf8');
    const j = was.indexOf(from, was.indexOf(mark));
    if (was.indexOf(mark) < 0 || j < 0) throw new Error(`not found: ${name}`);
    const red: string[] = [];
    try {
      writeFileSync(file, was.slice(0, j) + to + was.slice(j + from.length));
      for (const [config, spec] of [['jest.config.js', 'test/program-week-copy.spec.ts'], ['jest.rls.config.js', 'test/rls/program-week-copy-rls.spec.ts'], ['jest.rls.config.js', 'test/rls/lo-copy-week-attack-rls.spec.ts']]) {
        const out = `/tmp/lo-break-${process.pid}.json`;
        if (existsSync(out)) rmSync(out);
        const run = spawnSync('npx', ['jest', '--config', config, spec, '--runInBand', '--testTimeout=45000', '--json', `--outputFile=${out}`], { encoding: 'utf8' });
        const who = spec.includes('lo-copy') ? 'LO' : config === 'jest.config.js' ? 'U' : 'L';
        if (!existsSync(out)) { red.push(`${who} CRASH ${run.stderr.slice(-300)}`); continue; }
        const r = JSON.parse(readFileSync(out, 'utf8'));
        if (r.numRuntimeErrorTestSuites) red.push(`${who} DID NOT RUN ${String(r.testResults[0].message).slice(0, 400)}`);
        for (const t of r.testResults[0].assertionResults) if (t.status === 'failed') red.push(`${who}: ${t.title.slice(0, 90)}`);
      }
    } finally {
      writeFileSync(file, was);
    }
    process.stdout.write(`\nBREAK ${name} -> ${red.length} red${red.map((x) => `\nBREAK    ${x.replace(/\n/g, ' ')}`).join('')}\n`);
  }, 300000);
});
