import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const O = 'src/onboarding/onboarding.service.ts';
const R = 'src/roman/context/roman-client-context.service.ts';
const live = 'test/rls/signup-keeps-coach-rls.spec.ts';
type Break = [string, string, string, string];
const breaks: Break[] = [
  ['0 nothing broken', O, 'x', 'x'],
  ['1 the hold does not lift', O, 'held ? macros.tdee : 0', '0'],
  ['2 no hold under 18', O, 'macros.maintenance_hold || resolved.inputs.age_years < NO_DEFICIT_UNDER_AGE', 'macros.maintenance_hold || NO_DEFICIT_UNDER_AGE < 0'],
  ['3 no hold for a health yes', O, 'macros.maintenance_hold || resolved.inputs.age_years', 'resolved.inputs.age_years'],
  ['4 the calorie floor not looked at', O, 'Math.max(macros.floor_kcal, held', 'Math.max(0, held'],
  ['5 at maintenance counts as under it', O, 'live.calories_kcal >= least', 'live.calories_kcal > least'],
  ['6 every live row is kept', O, 'live && coachSetTarget(live, coach?.id) &&', 'live &&'],
  ['7 the number of an earlier coach is kept', O, 'coachSetTarget(live, coach?.id)', 'coachSetTarget(live, live.coach_id)'],
  ['8 the answer names the worked-out number', O, 'kept?.calories_kcal ?? macros.calories', 'macros.calories'],
  ['9 the answer says floor', O, '!kept && macros.floor_applied', 'macros.floor_applied'],
  ['10 no lock', O, 'await lockProfileRow(tx, clientId);', ''],
  ['11 read as of the start of the end', O, 'effective_from: { lte: new Date() } },', 'effective_from: { lte: now } },'],
  ['12 an archived row counts', O, 'client_id: clientId, archived_at: null, effective_from: { lte: new Date() }', 'client_id: clientId, effective_from: { lte: new Date() }'],
  ['13 a row dated ahead counts', O, 'archived_at: null, effective_from: { lte: new Date() } },', 'archived_at: null },'],
  ['14 the oldest row is taken', O, "orderBy: { effective_from: 'desc' },", "orderBy: { effective_from: 'asc' },"],
  ['15 no row ever', O, 'if (!kept) {', 'if (!live) {'],
  ['16 Roman: every row under a coach is the coach s', R, 'coachSetTarget(macroTarget, macroTarget.coach_id);', 'true;'],
  ['17 Roman: the note of the server handed on', R, 'byCoach && mayUse(macroTarget.coach_id)', 'mayUse(macroTarget.coach_id)'],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
const lines: string[] = [];
breaks.forEach(([name, file, from, to], n) => {
  const before = readFileSync(file, 'utf8');
  if (n > 0) {
    const times = before.split(from).length - 1;
    if (times !== 1) {
      lines.push(`BREAK ${name} | NOT DONE: found ${times} times`);
      return;
    }
    writeFileSync(file, before.replace(from, () => to));
  }
  const red: string[] = [];
  sql('DROP DATABASE IF EXISTS zz_break WITH (FORCE)');
  sql('CREATE DATABASE zz_break TEMPLATE rls_replay');
  const args = ['jest', '--config', 'jest.rls.config.js', live, '--runInBand', '--testTimeout=60000', '--json', '--outputFile=/tmp/zz.json'];
  spawnSync('npx', args, { env: { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_break` } });
  const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
  for (const f of out.testResults) {
    if (f.assertionResults.length === 0) red.push(`DID NOT RUN: ${String(f.message).slice(0, 300)}`);
    for (const a of f.assertionResults) if (a.status !== 'passed') red.push(a.title);
  }
  writeFileSync(file, before);
  lines.push(`BREAK ${name} | ran ${out.numTotalTests} | red ${red.length}${red.map((r) => `\nBREAKRED   ${r}`).join('')}`);
});

it('every break is run', () => {
  process.stdout.write(`\n${lines.join('\n')}\n`);
  expect(lines.filter((l) => l.includes('NOT DONE'))).toEqual([]);
});
