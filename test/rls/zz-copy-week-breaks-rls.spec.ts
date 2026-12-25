/* scratch, never committed: breaks each part once and names the cases that turn red */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
const W = 'src/workout-builder/program-week-copy.ts';
const L = 'src/workout-builder/program-library.service.ts';
const A = 'src/workout-builder/workout-builder-autosave.service.ts';
const B = 'src/workout-builder/workout-builder.service.ts';
const M = 'src/ai/gateway/materialisers/edit-workout-plan.materialiser.ts';
const after = (text: string, mark: string, from: string, to: string) => {
  const i = text.indexOf(mark);
  const j = text.indexOf(from, i);
  if (i < 0 || j < 0) throw new Error(`not found: ${mark} / ${from}`);
  return text.slice(0, j) + to + text.slice(j + from.length);
};
const E = 'private editGrid<T>';
const breaks: [string, string, string, string, string][] = [
  ['none', W, 'export', 'export', 'export'],
  ['lock on the grid', L, E, "await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PROGRAM_GRID}::int4, hashtext(${programId}))`;", ''],
  ['lock on the row of the program', L, E, "await tx.$executeRaw`SELECT 1 FROM \"WorkoutProgram\" WHERE \"id\" = ${programId} FOR NO KEY UPDATE`;", ''],
  ['full row lock in place of NO KEY', L, E, 'FOR NO KEY UPDATE', 'FOR UPDATE'],
  ['one transaction', L, E, 'return change(tx,', 'return change(this.prisma,'],
  ['one step in the history', L, 'async copyWeek(', "await this.bumpRevision(tx, actor, programId, 'manual_edit', copy);", "await this.bumpRevision(tx, actor, programId, 'manual_edit'); await this.bumpRevision(tx, actor, programId, 'manual_edit', copy);"],
  ['the retry key', L, 'async copyWeek(', 'idempotencyKey,\n      () =>', "idempotencyKey + Math.random(),\n      () =>"],
  ['target check', L, 'async copyWeek(', 'into.length === 0 || into.includes(week) || new Set(into).size !== into.length', 'into.length === 0'],
  ['range check of the targets', L, 'async copyWeek(', 'for (const target of into) this.assertSlot(program, target, 0);', ''],
  ['undo: version', W, 'export async function undoWeekCopy', '|| program.version !== version', ''],
  ['undo: the days as the copy left them', W, 'export async function undoWeekCopy', 'if (now.length !== left.size || now.some((d) => !left.has(d.id))) return gone();', ''],
  ['undo: a made workout saved', W, 'export async function undoWeekCopy', 'AND "version" = 1', ''],
  ['undo: a made workout renamed', W, 'export async function undoWeekCopy', 'AND "updated_at" = "created_at"', ''],
  ['undo: both checks of a made workout', W, 'export async function undoWeekCopy', 'AND "version" = 1 AND "updated_at" = "created_at"', ''],
  ['undo: the lock on the made workouts', W, 'export async function undoWeekCopy', '\n    FOR UPDATE`', '`'],
  ['undo: bring back first', W, 'export async function undoWeekCopy', "  await tx.workoutPlan.updateMany({\n    where: { id: { in: copy.made } },", "  await tx.workoutPlan.updateMany({ where: { id: { in: copy.replaced } }, data: { archived_at: null } });\n  await tx.workoutPlan.updateMany({\n    where: { id: { in: copy.made } },"],
  ['undo: nothing is brought back', W, 'export async function undoWeekCopy', 'if (copy.replaced.length === 0) return;', 'if (copy.replaced.length >= 0) return;'],
  ['superset groups', W, 'export function dayPlanRows', 'return { ...e, superset_group_id: g };', 'return { ...e, superset_group_id: g && e.superset_group_id };'],
  ['the day on which the week rests', W, 'export async function writeWeekCopy', 'day_index: { in: week.map((d) => d.day_index ?? 0) },', ''],
  ['keep', W, 'export async function writeWeekCopy', "ifFilled === 'keep' ? filled", "ifFilled !== 'keep' ? filled"],
  ['the replaced day is archived', W, 'export async function writeWeekCopy', 'if (replaced.length > 0)', 'if (replaced.length < 0)'],
  ['a name with a place', W, 'export async function writeWeekCopy', 'if (NAMED_BY_PLACE.test(d.name)) source.name = null;', ''],
  ['both clocks the same', W, 'export async function writeWeekCopy', ', created_at: at, updated_at: at', ', created_at: at'],
  ['autosave into an archived workout', A, 'private async lockPlanAndHead', ' || rows[0].archived_at', ''],
  ['save into an archived workout', B, 'async setExercises(', ' || planRows[0].archived_at', ''],
  ['rename of an archived workout', B, 'async updatePlan(', 'where: { id: planId, archived_at: null }', 'where: { id: planId }'],
  ['a draft for an archived workout', M, 'const lockedRows', ' || locked.archived_at', ''],
  ['ids in the history answer', L, 'async listRevisions(', 'day_count: dayCount,', 'day_count: dayCount, copy: Reflect.get(s, "copy"),'],
];
describe('breaks', () => {
  it.each(breaks.filter(([n]) => ['none', 'lock on the row of the program'].includes(n)))('%s', (name, file, mark, from, to) => {
    const was = readFileSync(file, 'utf8');
    const red: string[] = [];
    try {
      writeFileSync(file, after(was, mark, from, to));
      for (const [config, spec] of [['jest.config.js', 'test/program-week-copy.spec.ts'], ['jest.rls.config.js', 'test/rls/program-week-copy-rls.spec.ts']]) {
        const out = `/tmp/break-${process.pid}.json`;
        if (existsSync(out)) rmSync(out);
        const run = spawnSync('npx', ['jest', '--config', config, spec, '--runInBand', '--testTimeout=45000', '--json', `--outputFile=${out}`], { encoding: 'utf8' });
        if (!existsSync(out)) { red.push(`CRASH ${run.stderr.slice(-400)}`); continue; }
        const r = JSON.parse(readFileSync(out, 'utf8'));
        if (r.numRuntimeErrorTestSuites) red.push(`DID NOT RUN ${String(r.testResults[0].message).slice(0, 600)}`);
        for (const t of r.testResults[0].assertionResults) if (t.status === 'failed') red.push(`${config === 'jest.config.js' ? 'U' : 'L'}: ${t.title.slice(0, 110)}`);
      }
    } finally {
      writeFileSync(file, was);
    }
    process.stdout.write(`\nBREAK ${name} -> ${red.length} red${red.map((x) => `\nBREAK    ${x.replace(/\n/g, ' ')}`).join('')}\n`);
  }, 240000);
});
