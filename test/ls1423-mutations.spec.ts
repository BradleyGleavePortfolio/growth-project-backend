/** LS lens, growth-project-backend#1423: one line undone at a time, the pull request's own tests run on it. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const LATER = 'src/workout-builder/plan-day-later.ts';
const SERVICE = 'src/workout-builder/plan-days.service.ts';
const NOTIFY = 'src/notifications/notifications.service.ts';
const MUTANTS: [string, string, string, string][] = [
  ['M1 the second goes by the first', LATER, 'return same[nth] ??', 'return same[0] ??'],
  ['M2 one more there never follows', LATER, '(same.every(leaves) ? same[same.length - 1] : undefined)', 'undefined'],
  ['M3 swapped onto one that stands: both stay', LATER, 'return other === key;', 'return other === key || true;'],
  ['M4 rounds though one row had another number', LATER, 'together.every((n) => later[n].sets === sets) && ', ''],
  ['M5 rounds though two numbers are asked', LATER, 'news.size === 1', 'news.size >= 1'],
  ['M6 the old weight stays after a swap', LATER, 'swapped && { weight_lbs: null }', 'swapped && {}'],
  ['M7 the old swap choices stay', LATER, 'alternative_external_ids: [], notes }', 'notes }'],
  ['M8 added inside a superset', LATER, 'while (group && placed[at]?.superset_group_id === group) at += 1;', 'void group;'],
  ['M9 a day may end empty', LATER, 'placed.length === 0 || leavesAll', 'leavesAll'],
  ['M10 alone in its superset stays so', LATER, 'null : aloneIsNormal(placed)', 'null : placed'],
  ['M11 the unit is not looked at', LATER, "had('reps_or_duration_seconds', 'unit')", "had('reps_or_duration_seconds')"],
  ['M12 an order on another list of the same length', LATER, 'keys.length === here.length && keys.every((key, i) => key === here[i].key)', 'keys.length === here.length'],
  ['M13 added though it is there', LATER, 'added.from !== null || placeOf(added) >= 0', 'added.from !== null'],
  ['M14 the note over an own one', LATER, "had('notes') && { notes }", '{ notes }'],
  ['M15 numbers over own ones after a swap', LATER, "had('rest_seconds') ?", "swapped || had('rest_seconds') ?"],
  ['M16 a later day is never told', SERVICE, 'tell(d.id, dayText(stands.rows, stands.note), dayText(out.rows, stands.note));', ''],
  ['M17 a day that reads the same is told', SERVICE, 'if (before !== after) was.set(day, before);', 'was.set(day, before);'],
  ['M18 the push opens the tab again', NOTIFY, "['workout_assigned', 'workout_reminder'].includes(kind)", "['workout_assigned', 'workout_updated', 'workout_reminder'].includes(kind)"],
];
const run = () => {
  const args = ['jest', '--ci', '--runInBand', 'test/plan-day-later.spec.ts', 'test/plan-days-tell-be.spec.ts', 'test/plan-days-tell-holds.spec.ts'];
  const r = spawnSync('npx', args, { encoding: 'utf8', timeout: 240_000, env: { ...process.env, FORCE_COLOR: '0' } });
  const all = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...all.matchAll(/^\s+\u25cf (.+)$/gm)].map((m) => m[1]))];
  return { ok: r.status === 0, red, tests: /^Tests:.*$/m.exec(all)?.[0] ?? all.slice(-400), types: /error TS\d+.*/.exec(all)?.[0] };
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
