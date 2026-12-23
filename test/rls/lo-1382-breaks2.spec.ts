/** Seat LO: breaks one line at a time and runs the live suites at it. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const READ = 'src/workout-builder/planned-workouts-read.service.ts';
const TEAM = 'src/workout-builder/tenant-clients.ts';
const TAKE = 'src/workout-builder/planned-workout-removal.ts';
const LIVE = 'test/rls/planned-workouts-read-be.spec.ts';
const PROBE = 'test/rls/lo-1382-probe.spec.ts';
const BREAKS: Array<[string, string, string, string, string?]> = [
  ['team: a closed delegation counts, at the probe', TEAM, '{ ...pair, unassigned_at: null }', 'pair', PROBE],
  ['maker of the first day, at the probe', READ, 'madeBy(open[0])', 'madeBy(all[0])', PROBE],
  ['the zone of the coach first', READ, 'this.prisma, clientId)) ??', 'this.prisma, actor.id)) ??'],
  ['missed ones oldest first', READ, '.reverse()', ''],
  ['any other day of the client in a copy', READ, 'left: open.length', 'left: upcoming.length'],
  ['one more than a removal takes', READ, '.slice(0, SINGLE_WORKOUTS_MAX)', '.slice(0, SINGLE_WORKOUTS_MAX + 1)'],
  ['the mark of the sign-up is not read', READ, 'program.revisions.length > 0', 'false'],
  ['the name of the plan as it is now', READ, 'd.snapshot?.plan_name ?? d.workout_plan.name', 'd.workout_plan.name'],
];

describe('LO-1382 breaks', () => {
  it.each(BREAKS)(
    '%s',
    (name, file, from, to, suite = LIVE) => {
      const whole = readFileSync(file, 'utf8');
      if (whole.split(from).length < 2) throw new Error(`not in the file: ${from}`);
      try {
        if (from) writeFileSync(file, whole.split(from).join(to));
        const args = ['jest', '--config', 'jest.rls.config.js', suite, '--runInBand', '--testTimeout=60000'];
        const run = spawnSync('npx', args, { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined } });
        const out = `${run.stdout}${run.stderr}`;
        const red = [...new Set(out.split('\n').filter((l) => /^\s+●/.test(l)).map((l) => l.trim()))];
        const tests = out.split('\n').find((l) => l.startsWith('Tests:')) ?? 'no tests line';
        process.stdout.write(`LOBREAK ${name} | exit ${run.status} | ${tests} | ${red.slice(0, 3).join(' ; ')}\n`);
      } finally {
        writeFileSync(file, whole);
      }
    },
    240_000,
  );
});
