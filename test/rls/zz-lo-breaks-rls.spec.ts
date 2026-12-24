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
const UNIT = 'test/workout-builder.service.spec.ts';
const UNIT2 = 'src/workout-builder/workout-builder.service.spec.ts';
const REST = ['test/rls/plan-days-finish-be.spec.ts', 'test/rls/coach-removes-any-rls.spec.ts'];
const BREAKS: Break[] = [
  { name: 'SAVE A: the version of "Save changes" says no note', edits: [[`${W}workout-builder.service.ts`, '        plan_meta_json: planMetaJson(plan),\n        author_id: authorId,', '        plan_meta_json: planMetaJson({ ...plan, day_note: null }),\n        author_id: authorId,']], red: null, suites: [LIVE, PLAIN, UNIT, UNIT2, ...REST, ATTACK] },
  { name: 'SAVE B: "Save changes" reads the workout by a select that forgets the note', edits: [[`${W}workout-builder.service.ts`, "    const plan = await tx.workoutPlan.findUnique({ where: { id: planId } });\n    if (!plan) throw new NotFoundException('Workout plan not found');\n    const last", "    const plan = await tx.workoutPlan.findUnique({ where: { id: planId }, select: { name: true, type: true, duration_estimate_minutes: true, week_index: true, day_index: true } });\n    if (!plan) throw new NotFoundException('Workout plan not found');\n    const last"]], red: null, suites: ['TSC', LIVE, PLAIN, UNIT, UNIT2, ATTACK] },
];

const url = new URL(process.env.TEST_DATABASE_URL ?? '');
const admin = new URL(url);
admin.pathname = '/postgres';
admin.search = '';
const psql = (sql: string) => execFileSync('psql', [admin.toString(), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
const run = (suite: string): string[] => {
  if (suite === 'TSC') {
    const r = spawnSync('npx', ['tsc', '--noEmit', '-p', 'tsconfig.json'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' } });
    process.stdout.write(`  type check: exit ${r.status} ${r.stdout.slice(0, 600)}\n`);
    return r.status === 0 ? [] : [`TSC ${r.stdout.slice(0, 400)}`];
  }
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
