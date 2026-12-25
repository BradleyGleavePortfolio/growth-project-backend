/** LS lens, growth-project-backend#1423: one line of the save undone at a time, the pull request's own live suite run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const SERVICE = 'src/workout-builder/plan-days.service.ts';
const DTO = 'src/workout-builder/plan-days.dto.ts';
const MUTANTS: [string, string, string, string][] = [
  ['D1 the read below the lock takes any client', SERVICE, 'where: { id: { in: ids }, client_id: clientId },', 'where: { id: { in: ids } },'],
  ['D2 a finished day is changed', SERVICE, 'd.completed_at || d.skipped_at || ', 'd.skipped_at || '],
  ['D3 a day left out is changed', SERVICE, 'd.completed_at || d.skipped_at || ', 'd.completed_at || '],
  ['D4 a damaged day is changed', SERVICE, '!d.snapshot || !readable', '!d.snapshot'],
  ['D5 the note of the edited day goes along', SERVICE, '{ ...change, note: stands.note }', 'change'],
  ['D6 the audit row counts one', SERVICE, 'days: changed.length', 'days: 1'],
  ['D7 a repeated key names every day', SERVICE, 'later.filter((d) => isKnownKey(storedDay(d).edits, key))', 'later'],
  ['D8 the look at the access above the lock', SERVICE, `await this.workoutBuilder.assertCanAccessClient(caller.id, clientId, tx);
`, '\n'],
  ['D9 the lock holds the edited day alone', SERVICE, 'AND "id" = ANY(${ids}::text[])', 'AND "id" = ANY(${[id]}::text[])'],
  ['D10 the edited day may stand in also', SERVICE, "if (also.includes(id)) throw new BadRequestException('also: holds the day of the path itself');", ''],
  ['D11 no limit of 200', DTO, '@ArrayMaxSize(200)\n  @ArrayUnique()\n', '@ArrayUnique()\n'],
  ['D12 the change of the note goes with exercises only: note alone reaches later days', SERVICE, 'if (exercises) {\n        const carry = changeFor(day.rows, list);', 'if (list) {\n        const carry = changeFor(day.rows, list);'],
];
const run = () => {
  const args = ['jest', '--config', 'jest.rls.config.js', 'test/rls/plan-days-save-be.spec.ts', '--runInBand', '--testTimeout=60000'];
  const r = spawnSync('npx', args, { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-600), types: /error TS\d+.*/.exec(all)?.[0] };
};

it('every one of them is found', () => {
  const lines: string[] = [];
  const alive: string[] = [];
  const clean = run();
  lines.push(`as it is: ${clean.ok} ${clean.tests}`);
  for (const [name, file, from, to] of MUTANTS) {
    const real = readFileSync(file, 'utf8');
    if (real.split(from).length !== 2) { lines.push(`${name}: NOT ONE PLACE (${real.split(from).length - 1})`); alive.push(name); continue; }
    let got: ReturnType<typeof run>;
    try {
      writeFileSync(file, real.replace(from, () => to));
      got = run();
    } finally {
      writeFileSync(file, real);
    }
    if (got.ok || got.types) alive.push(name);
    lines.push(`${name}: ${got.ok ? 'ALIVE' : 'red'} ${got.tests} ${got.types ?? ''} ${got.red.slice(0, 3).join(' || ')}`);
  }
  process.stdout.write('\n' + lines.map((l) => `LS| ${l}`).join('\n') + '\n');
  expect(clean.ok).toBe(true);
  expect(alive).toEqual([]);
}, 1_500_000);
