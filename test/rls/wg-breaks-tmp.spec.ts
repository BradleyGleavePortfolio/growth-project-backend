/** Throwaway: undoes each new condition once and lists the cases that go red. Never committed. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const B = 'src/workout-builder/workout-builder.service.ts';
const W = 'src/workout-builder/write-conflict.ts';
const C = 'src/workout-builder/program-week-copy.ts';
const A = 'src/ai/gateway/ai-approval.service.ts';
const M = 'src/ai/gateway/materialisers/assign-workout.materialiser.ts';
const R = 'src/packages/asset-resolvers/workout.resolver.ts';
const own = 'const own = { program_id: program.id, coach_id: program.coach_id };';
const list: [string, string, string, string][] = [
  ['nothing (control)', B, 'bought = false,', 'bought = false,'],
  ['1 an empty PATCH writes as before', B, 'Object.keys(data).length > 0', 'Object.keys(data).length >= 0'],
  ['1 an empty PATCH does not ask whether it is live', B, 'workoutPlan.count({ where });', 'workoutPlan.count({ where: { id: planId } });'],
  ['2 no second try', B, 'return onceMoreAfterConflict(save);', 'return save();'],
  ['2 a second loss leaves as it is', W, 'throw coerceSerializationConflict(err);', 'throw err;'],
  ['2 the conflict of a raw query is not known', W, "(err.code === 'P2010' &&", "(err.code === 'P0000' &&"],
  ['2 the conflict of a typed query is not known', W, "err.code === 'P2034' ||", "err.code === 'P0000' ||"],
  ['2 every failure of a raw query is a conflict', W, '/\\b(40001|40P01)\\b/.test(err.message)', 'true'],
  ['2 every failure is tried again', W, '    if (!isWriteConflict(err)) throw err;\n', '    void err;\n'],
  ['3 the approval does not know the code', A, 'err.code === PLAN_GONE)', "err.code === 'NONE')"],
  ['3 every code of the kind is a 404', A, 'err instanceof LiveCreateMaterialiseError && err.code === PLAN_GONE', 'err instanceof LiveCreateMaterialiseError'],
  ['4 the made ones: ids only', C, 'where: { id: { in: copy.made }, ...own },', 'where: { id: { in: copy.made } },'],
  ['4 the made ones: a short count goes on', C, '  if (count !== copy.made.length) return gone();\n', '  void count;\n'],
  ['4 the replaced ones: ids only', C, 'where: { id: { in: copy.replaced }, ...own },', 'where: { id: { in: copy.replaced } },'],
  ['4 without the program', C, own, 'const own = { coach_id: program.coach_id };'],
  ['4 without the coach', C, own, 'const own = { program_id: program.id };'],
  ['5 one client gets it', B, 'if (plan.archived_at && !bought)', 'if (false as boolean)'],
  ['5 the lock before that look', B, 'FOR KEY SHARE`;', '`;'],
  ['5 a draft gives it', M, 'if (now?.archived_at)', 'if (false as boolean)'],
  ['5 the draft looks before its insert', M, 'if (now?.archived_at)', 'if (plan.archived_at)'],
  ['6 a sold package is refused too', R, '      true, // bought', '      false, // bought'],
];

it('breaks', () => {
  const out: string[] = [];
  const run = (config: string, ...files: string[]) => {
    const report = '/tmp/wg-report.json';
    writeFileSync(report, '{}');
    spawnSync('npx', ['jest', '-c', config, ...files, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${report}`], { stdio: 'ignore', env: process.env });
    const r = JSON.parse(readFileSync(report, 'utf8'));
    if (!r.testResults) return ['CRASHED'];
    return r.testResults.flatMap((t: any) => [
      ...(t.assertionResults.length === 0 ? [`NOT RUN: ${String(t.message).slice(0, 300)}`] : []),
      ...t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title),
    ]);
  };
  for (const [name, file, from, to] of list) {
    const before = readFileSync(file, 'utf8');
    if (before.split(from).length !== 2) {
      out.push(`BREAK ${name} | NOT FOUND ONCE`);
      continue;
    }
    let text = before.replace(from, () => to);
    // The look before the insert needs the column in the first read.
    if (name.startsWith('5 the draft looks before')) text = text.replace('day_note: true,', 'day_note: true, archived_at: true,');
    writeFileSync(file, text);
    try {
      const live = run('jest.rls.config.js', 'test/rls/workout-gone-be-rls.spec.ts');
      const plain = run('jest.config.js', 'test/workout-gone-be.spec.ts', 'test/several-clients-give.spec.ts');
      out.push(`BREAK ${name} | live ${live.length} | plain ${plain.length}`);
      out.push(...live.map((t: string) => `   L ${t}`), ...plain.map((t: string) => `   U ${t}`));
    } finally {
      writeFileSync(file, before);
    }
  }
  process.stdout.write(`\n${out.map((l) => `WG> ${l}`).join('\n')}\n`);
}, 1_500_000);
