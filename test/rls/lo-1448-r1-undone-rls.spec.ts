/** LO lens, round 1 of growth-project-backend#1448: each new condition undone alone, then the live suite of the change. */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';

const MEALS = 'src/real-meal-plans/real-meal-plans.service.ts';
const BUILD = 'src/workout-builder/workout-builder.service.ts';
const LIB = 'src/workout-builder/program-library.service.ts';
const LIVE = 'test/rls/archived-no-give-rls.spec.ts';
const PLAIN = 'test/mwb-program-library.service.spec.ts';
const undone: [string, string, string, string][] = [
  ['meal several: archived', MEALS, ' || client.role !== own.role || client.archived_at)', ' || client.role !== own.role)'],
  ['meal one: archived', MEALS, '...coachStudent(coachId), archived_at: null },', '...coachStudent(coachId) },'],
  ['gate: archived', BUILD, "if (client.archived_at || client.role !== 'student')", "if (client.role !== 'student')"],
  ['gate: role', BUILD, "if (client.archived_at || client.role !== 'student')", 'if (client.archived_at)'],
  ['workout several: old gate', BUILD, 'await this.assertMayGiveTo(coachId, client_id, tx);', 'await this.assertCanAccessClient(coachId, client_id, tx);'],
  ['workout one: old gate', BUILD, 'else await this.assertMayGiveTo(coachId, dto.client_id);', 'else await this.assertCanAccessClient(coachId, dto.client_id);'],
  ['bought: new gate', BUILD, 'if (bought) await this.assertCanAccessClient(coachId, dto.client_id);', 'if (bought) await this.assertMayGiveTo(coachId, dto.client_id);'],
  ['copy for one: old gate', BUILD, 'await this.assertMayGiveTo(coachId, clientId);', 'await this.assertCanAccessClient(coachId, clientId);'],
  ['days for one: old gate', BUILD, "'Program not found');\n    await this.assertMayGiveTo(coachId, dto.client_id);", "'Program not found');\n    await this.assertCanAccessClient(coachId, dto.client_id);"],
  ['program several: answer of the look dropped', LIB, 'if (out) return out;', 'void out;'],
  ['program several: row not held', LIB, 'await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${clientId} FOR SHARE`;', ''],
  ['program several: gone reads as not theirs', LIB, 'if (e instanceof NotFoundException) {\n        return {\n          client_id: clientId,\n          status: \'failed\',\n          code: \'client_not_found\'', 'if (e instanceof NotFoundException) {\n        return {\n          client_id: clientId,\n          status: \'failed\',\n          code: \'not_your_client\''],
  ['program several: look on another connection', LIB, 'assertMayGiveTo(actorId, clientId, tx)', 'assertMayGiveTo(actorId, clientId)'],
];
const run = (config: string[], spec: string) => {
  const out = '/tmp/lo-1448.json';
  rmSync(out, { force: true });
  spawnSync('npx', ['jest', ...config, spec, '--json', `--outputFile=${out}`, '--silent', '--runInBand', '--testTimeout=60000'], { encoding: 'utf8', env: process.env });
  if (!existsSync(out)) return { ran: 0, red: ['no result file'] };
  const all = (JSON.parse(readFileSync(out, 'utf8')) as {
    testResults: { assertionResults: { status: string; title: string }[] }[];
  }).testResults.flatMap((t) => t.assertionResults);
  return { ran: all.length, red: all.filter((t) => t.status === 'failed').map((t) => t.title) };
};

describe('LO 1448 round 1: undone alone', () => {
  it.each(undone)('%s', (name, file, is, was) => {
    const whole = readFileSync(file, 'utf8');
    expect(whole.split(is)).toHaveLength(2);
    try {
      writeFileSync(file, whole.replace(is, () => was));
      const live = run(['--config', 'jest.rls.config.js'], LIVE);
      const plain = file === LIB ? run([], PLAIN) : { ran: 0, red: [] };
      console.log(`LO-UNDONE ${name}: live ${live.ran} run, red: ${live.red.join(' | ') || 'none'} ;; plain ${plain.ran} run, red: ${plain.red.join(' | ') || 'none'}`);
      expect(live.ran).toBe(20);
      expect(live.red.length + plain.red.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(file, whole);
    }
  }, 180_000);
});
