/** LO seat: parts undone, main's source, and the merge with #1389. Throwaway: never merged. */
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';

const LIVE = 'test/rls/builder-note-be.spec.ts';
const PLAIN = 'test/builder-note-be.spec.ts';
const ATTACK = 'test/rls/zz-lo-attack-rls.spec.ts';
const SEVERAL = 'test/rls/zz-lo-several-rls.spec.ts';
const W = 'src/workout-builder/';
const AI = 'src/ai/gateway/materialisers/';
type Edit = [file: string, from: string, to: string];
type Break = { name: string; edits?: Edit[]; patch?: string; add?: [string, string]; red?: string[] | null; suites?: string[] };
const BREAKS: Break[] = [
  { name: 'MAIN: the source as on server main', patch: 'zz-lo-src-main', red: null, suites: [ATTACK] },
  { name: 'MERGE 1389, its side taken: the note forgotten', patch: 'zz-lo-1389-naive', red: ["that makes a client's day", 'several clients picked by hand'], suites: [PLAIN, SEVERAL, LIVE] },
  { name: 'MERGE 1389, the workout read in giveWorkout', patch: 'zz-lo-1389-good', red: [], suites: [PLAIN, SEVERAL, LIVE, ATTACK, 'test/rls/several-clients-rls.spec.ts'] },
  { name: 'again: the shared function without the key', edits: [[`${W}plan-exercise-fields.ts`, '    day_note: plan.day_note ?? null,\n', '']], red: ['undo twice'], suites: [LIVE] },
  { name: 'again: an old version leaves the note standing', edits: [[`${W}workout-builder-autosave.service.ts`, '    const out: RestoredPlanMeta = { day_note: null };\n', '    const out = {} as RestoredPlanMeta;\n']], red: ['a version from before the note'], suites: [LIVE] },
  { name: 'again: a program to many clients, the days without the note', edits: [[`${W}program-delivery.service.ts`, '        client_note: src.day_note,\n', '']], red: ['45 clients'], suites: [LIVE] },
  { name: 'again: the AI week note no longer first', edits: [[`${W}workout-builder.service.ts`, 'plan.client_note || source.day_note', 'source.day_note || plan.client_note']], red: ['an AI program'], suites: [LIVE] },
  { name: 'own: GET leaves the key out', edits: [[`${W}workout-builder.service.ts`, "    const plan = await this.prisma.workoutPlan.findUnique({\n      where: { id: planId },\n      include: {", "    const plan = await this.prisma.workoutPlan.findUnique({\n      where: { id: planId },\n      omit: { day_note: true },\n      include: {"]], red: ['is read back; Thursday'], suites: [LIVE] },
  { name: 'own: a change by Ask AI empties the note on the row', edits: [[`${AI}edit-workout-plan.materialiser.ts`, '              name: snapshot.meta.name,\n              type: snapshot.meta.type,\n              duration_estimate_minutes: snapshot.meta.duration_estimate_minutes,\n              version', '              name: snapshot.meta.name,\n              day_note: null,\n              type: snapshot.meta.type,\n              duration_estimate_minutes: snapshot.meta.duration_estimate_minutes,\n              version']], red: ['a change by Ask AI'], suites: [LIVE] },
  { name: 'own: the version of a delivered copy says no note', edits: [[`${W}program-delivery.service.ts`, 'planMetaJson(src)', 'planMetaJson({ ...src, day_note: null })']], red: ['every copy has them'], suites: [LIVE] },
  { name: 'own: the version of a fork says no note', edits: [[`${W}workout-builder.service.ts`, 'planMetaJson(newPlan)', 'planMetaJson({ ...newPlan, day_note: null })']], red: ['every copy has them'], suites: [LIVE] },
  { name: 'own: the version of the sign-up copy says no note', edits: [['src/onboarding/program-writer.ts', 'planMetaJson(plan.data)', 'planMetaJson({ ...plan.data, day_note: null })']], red: ['the whole program for one client'], suites: [LIVE, PLAIN] },
  { name: 'own: a later note goes to the days that stand', edits: [[`${W}workout-builder-autosave.service.ts`, "    const snapshot: Record<string, unknown> = planMetaJson(plan);\n", "    if ('day_note' in data) await tx.clientWorkoutAssignment.updateMany({ where: { workout_plan_id: planId }, data: { client_note: plan.day_note } });\n    const snapshot: Record<string, unknown> = planMetaJson(plan);\n"]], red: ['is read back; Thursday', "the client reads the day's note"], suites: [LIVE] },
  { name: 'own: 1440 minutes taken', edits: [[`${W}workout-builder-autosave.dto.ts`, 'const PLAN_MINUTES_MAX = 600;', 'const PLAN_MINUTES_MAX = 1440;']], red: ['refuses 601 minutes'], suites: [PLAIN] },
  { name: 'guard: a new writer of a version forgets the key', add: ['src/workout-builder/zz-new.ts', "export const w = (tx: any, p: any) =>\n  tx.workoutPlanRevision.create({ data: { workout_plan_id: p.id, plan_meta_json: { name: p.name, type: p.type } } });\n"], red: ['that writes a version of a workout'], suites: [PLAIN] },
  { name: "guard: a new maker of a client's day forgets it", add: ['src/workout-builder/zz-new.ts', "export const w = (tx: any, p: any) =>\n  tx.clientWorkoutAssignment.create({ data: { workout_plan_id: p.id } });\n"], red: ["that makes a client's day"], suites: [PLAIN] },
  { name: "guard: a new maker with createMany forgets it (REPORT)", add: ['src/workout-builder/zz-new.ts', "export const w = (tx: any, p: any, ids: string[]) =>\n  tx.clientWorkoutAssignment.createMany({ data: ids.map((client_id) => ({ workout_plan_id: p.id, client_id })) });\n"], red: null, suites: [PLAIN] },
];

const url = new URL(process.env.TEST_DATABASE_URL ?? '');
const admin = new URL(url);
admin.pathname = '/postgres';
admin.search = '';
const psql = (sql: string) => execFileSync('psql', [admin.toString(), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
const run = (suite: string): string[] => {
  const out = `/tmp/lo-break-${Date.now()}.json`;
  const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' };
  const live = suite.includes('/rls/');
  if (live) {
    psql('DROP DATABASE IF EXISTS rls_lo_break WITH (FORCE)');
    psql('CREATE DATABASE rls_lo_break TEMPLATE rls_replay');
    const own = new URL(url);
    own.pathname = '/rls_lo_break';
    env.TEST_DATABASE_URL = own.toString();
  } else delete env.TEST_DATABASE_URL;
  const config = live ? 'jest.rls.config.js' : 'jest.config.js';
  const args = ['jest', '--config', config, suite, '--runInBand', '--testTimeout=120000', '--json', `--outputFile=${out}`];
  const said = spawnSync('npx', args, { env, encoding: 'utf8', maxBuffer: 1 << 28 });
  for (const line of `${said.stdout}\n${said.stderr}`.split('\n')) {
    if (line.includes('LO-RESULT')) process.stdout.write(`  in ${suite}: ${line}\n`);
  }
  if (!existsSync(out)) return [`NOT RUN: ${said.stderr.slice(-600)}`];
  const r = JSON.parse(readFileSync(out, 'utf8'));
  process.stdout.write(`  ran ${suite}: ${r.numPassedTests} passed, ${r.numFailedTests} failed, ${r.numPendingTests} skipped\n`);
  if (r.numTotalTests === 0) return [`NOT RUN: ${String(r.testResults[0]?.message).slice(0, 600)}`];
  return r.testResults.flatMap((f: { assertionResults: { status: string; title: string; failureMessages: string[] }[] }) =>
    f.assertionResults.filter((a) => a.status !== 'passed').map((a) => `${a.title} >> ${(a.failureMessages[0] ?? '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').slice(0, 220)}`),
  );
};

describe('LO breaks', () => {
  it.each(BREAKS)('$name', ({ name, edits = [], patch, add, red, suites = [LIVE] }) => {
    const kept = new Map<string, string>();
    const file = patch && `test/rls/${patch}.patch`;
    let found: string[] = [];
    try {
      if (file) execFileSync('git', ['apply', '--whitespace=nowarn', file], { stdio: 'pipe' });
      if (add) writeFileSync(add[0], add[1]);
      for (const [f, from, to] of edits) {
        const text = readFileSync(f, 'utf8');
        if (!kept.has(f)) kept.set(f, text);
        const n = text.split(from).length - 1;
        if (n !== 1) throw new Error(`${name}: ${n} places in ${f}`);
        writeFileSync(f, text.split(from).join(to));
      }
      process.stdout.write(`BREAK ${name}\n`);
      found = suites.flatMap(run);
    } finally {
      for (const [f, text] of kept) writeFileSync(f, text);
      if (add) unlinkSync(add[0]);
      if (file) execFileSync('git', ['apply', '-R', '--whitespace=nowarn', file], { stdio: 'pipe' });
    }
    process.stdout.write(`BREAK-RESULT ${JSON.stringify({ name, red: found })}\n`);
    expect(found.filter((t) => t.startsWith('NOT RUN'))).toEqual([]);
    if (red === null) return;
    for (const part of red ?? []) expect(found.filter((t) => t.includes(part))).not.toEqual([]);
    if (red?.length === 0) expect(found).toEqual([]);
  }, 600_000);
});
