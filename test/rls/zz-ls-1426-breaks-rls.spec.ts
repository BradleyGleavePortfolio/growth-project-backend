/* scratch, never committed: each part undone alone, and the smallest cure of the row-layer case */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
const W = 'src/workout-builder/program-week-copy.ts';
const L = 'src/workout-builder/program-library.service.ts';
const A = 'src/workout-builder/workout-builder-autosave.service.ts';
const B = 'src/workout-builder/workout-builder.service.ts';
const M = 'src/ai/gateway/materialisers/edit-workout-plan.materialiser.ts';
const U = ['jest.config.js', 'test/program-week-copy.spec.ts'];
const V = ['jest.rls.config.js', 'test/rls/program-week-copy-rls.spec.ts'];
const X = ['jest.rls.config.js', 'test/rls/ls-1426-attack-rls.spec.ts'];
type Cut = [from: string, to: string];
const UNDO = 'export async function undoWeekCopy';
const breaks: { name: string; file: string; mark: string; cuts: Cut[]; run?: string[][] }[] = [
  { name: 'grid lock', file: L, mark: 'private editGrid<T>', cuts: [['await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PROGRAM_GRID}::int4, hashtext(${programId}))`;', '']] },
  { name: 'undo: version', file: W, mark: UNDO, cuts: [['|| program.version !== version', '']] },
  { name: 'undo: made workouts unchanged', file: W, mark: UNDO, cuts: [['AND "version" = 1 AND "updated_at" = "created_at"', '']] },
  { name: 'undo: made workouts row lock', file: W, mark: UNDO, cuts: [['\n    FOR UPDATE`', '`']] },
  { name: 'undo: days compared', file: W, mark: UNDO, cuts: [['if (now.length !== left.size || now.some((d) => !left.has(d.id))) return gone();', '']] },
  { name: 'undo: newest line', file: W, mark: UNDO, cuts: [["orderBy: { revision_index: 'desc' }", "orderBy: { revision_index: 'asc' }"]] },
  { name: 'archived: autosave and builder undo', file: A, mark: 'private async lockPlanAndHead', cuts: [[' || rows[0].archived_at', '']] },
  { name: 'archived: explicit save', file: B, mark: 'async setExercises(', cuts: [[' || planRows[0].archived_at', '']] },
  { name: 'archived: new name', file: B, mark: 'async updatePlan(', cuts: [['where: { id: planId, archived_at: null }', 'where: { id: planId }']] },
  { name: 'archived: Ask AI draft', file: M, mark: 'const lockedRows', cuts: [[' || locked.archived_at', '']] },
  { name: 'kept is counted', file: W, mark: 'export async function writeWeekCopy', cuts: [['kept: keep.size', 'kept: 0']] },
  { name: 'only live exercises are copied', file: W, mark: 'export const EXERCISES_IN_ORDER', cuts: [['where: { archived_at: null }, ', '']], run: [U, V, X] },
  { name: 'CURE of the row layer', file: W, mark: UNDO, run: [U, V, X], cuts: [
    ['AND "archived_at" IS NULL', 'AND "program_id" = ${program.id} AND "coach_id" = ${program.coach_id} AND "archived_at" IS NULL'],
    ['where: { id: { in: copy.replaced } }', 'where: { id: { in: copy.replaced }, program_id: program.id, coach_id: program.coach_id }'],
  ] },
];
describe('breaks', () => {
  it.each(breaks)('$name', ({ name, file, mark, cuts, run = [U, V] }) => {
    const was = readFileSync(file, 'utf8');
    const red: string[] = [];
    try {
      let text = was;
      for (const [from, to] of cuts) {
        const i = text.indexOf(mark);
        const j = text.indexOf(from, i);
        if (i < 0 || j < 0) throw new Error(`not found: ${mark} / ${from}`);
        text = text.slice(0, j) + to + text.slice(j + from.length);
      }
      writeFileSync(file, text);
      for (const [config, spec] of run) {
        const out = `/tmp/ls-break-${process.pid}.json`;
        if (existsSync(out)) rmSync(out);
        const r = spawnSync('npx', ['jest', '--config', config, spec, '--runInBand', '--testTimeout=45000', '--json', `--outputFile=${out}`], { encoding: 'utf8' });
        if (!existsSync(out)) { red.push(`CRASH ${r.stderr.slice(-400)}`); continue; }
        const j = JSON.parse(readFileSync(out, 'utf8'));
        if (j.numRuntimeErrorTestSuites) red.push(`DID NOT RUN ${String(j.testResults[0].message).slice(0, 500)}`);
        const all = j.testResults[0].assertionResults as { status: string; title: string }[];
        red.push(...all.filter((t) => t.status === 'failed').map((t) => `${spec.slice(5, 40)}: ${t.title.slice(0, 120)}`));
        process.stdout.write(`\nBREAK    (${spec} ran ${all.length})\n`);
      }
    } finally {
      writeFileSync(file, was);
    }
    process.stdout.write(`\nBREAK ${name} -> ${red.length} red${red.map((x) => `\nBREAK    ${x.replace(/\n/g, ' ')}`).join('')}\n`);
  }, 400_000);
});
