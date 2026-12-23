/** Seat LO: breaks one line at a time and runs the live suites at it. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const READ = 'src/workout-builder/planned-workouts-read.service.ts';
const TEAM = 'src/workout-builder/tenant-clients.ts';
const TAKE = 'src/workout-builder/planned-workout-removal.ts';
const LIVE = 'test/rls/planned-workouts-read-be.spec.ts';
const OFF = 'test/rls/coach-removes-any-rls.spec.ts';
const BREAKS: Array<[string, string, string, string, string?]> = [
  ['none, the control', READ, '', ''],
  ['own copy left out of the question', READ, '{ ...OWN_COPY, plans: withOpenDay }', '{ plans: withOpenDay }'],
  ['open day of any client', READ, '{ client_id: clientId, ...OPEN } } }', '{ ...OPEN } } }'],
  ['started counts as left', READ, 'all.filter((d) => fits(d, OPEN))', 'all.filter((d) => !d.completed_at)'],
  ['skipped counts as missed', READ, ' && !d.skipped_at', ''],
  ['today is no upcoming day', READ, 'open.filter((d) => d.on >= today)', 'open.filter((d) => d.on > today)'],
  ['maker of the first day, not of the first open day', READ, 'madeBy(open[0])', 'madeBy(all[0])'],
  ['total is what is shown', READ, 'single_workouts_total: singles.length', 'single_workouts_total: Math.min(singles.length, SINGLE_WORKOUTS_MAX)'],
  ['the day in UTC', READ, 'plannedDay(d.scheduled_for, dayOf)', 'd.scheduled_for.toISOString().slice(0, 10)'],
  ['no access check', READ, 'await this.workoutBuilder.assertCanAccessClient(actor.id, clientId);', ''],
  ['library without its rule', READ, ', ...this.programs.readableWhere(actor) }', ', is_template: true }'],
  ['done counts started ones', READ, 'd.completed_at).length as', 'd.started_at || d.completed_at).length as'],
  ['the order of the days', READ, "orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }]", "orderBy: [{ id: 'asc' }]"],
  ['other days of the programs, not only those ahead', READ, 'new Set(upcoming.map((d) => d.on))', 'new Set(all.map((d) => d.on))'],
  ['team: a closed delegation counts', TEAM, '{ ...pair, unassigned_at: null }', 'pair'],
  ['team: any role', TEAM, "{ role: 'coach', coach_id: headCoachId, ...member }", '{ coach_id: headCoachId, ...member }'],
  ['team: an old seat with a delegation counts', TEAM, '{ ...neverSeated, ...delegated }', 'delegated'],
  ['team: the seat of another head coach', TEAM, "{ role: 'coach', coach_id: headCoachId, ...member }", "{ role: 'coach', ...member }"],
  ['removal: started ones go too', TAKE, 'where: { ...mine, ...OPEN }', 'where: { ...mine, completed_at: null }', OFF],
  ['removal: a library program too', TAKE, '{ id: { in: what.programIds }, ...OWN_COPY }', '{ id: { in: what.programIds } }', OFF],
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
