// LS lens, #1438 round 2: one part undone at a time; a named case of the builder's four files has to turn red.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(1_200_000);
const say = (kind: string, value: unknown) => process.stdout.write(`LSOUT ${kind} ${JSON.stringify(value)}\n`);
const BLK = 'src/roman/context/roman-coach-client-block.ts';
const SVC = 'src/roman/context/roman-coach-client.service.ts';
const WHO = 'src/roman/context/roman-coach-client.ts';
const NUM = 'src/roman/guardrails/roman-coach-numbers.ts';
const PC = 'src/roman/guardrails/roman-post-check.ts';
const SPECS = ['turn', 'block', 'numbers', 'find-client', 'btest-lo-1438-r1', 'btest-ls-1438-r1'].map((n) => `test/roman/coach-client/${n}.spec.ts`);
const BREAKS: [string, string, string, string][] = [
  ['nothing (control)', BLK, 'export async function readCoachClientBlock', 'export async function readCoachClientBlock'],
  ['held back is not heard', SVC, '!heldBack &&\n', ''],
  ['food of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -6))', 'date: { gte: dateOnly(addDays(today, -6))'],
  ['weights of anybody', BLK, 'where: { user_id: clientId, date: { lte: dateOnly(today) } },\n            orderBy: [{ date: \'desc\' }, { logged_at', 'where: { date: { lte: dateOnly(today) } },\n            orderBy: [{ date: \'desc\' }, { logged_at'],
  ['check-ins of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -29))', 'date: { gte: dateOnly(addDays(today, -29))'],
  ['targets of anybody', BLK, 'where: { client_id: clientId, archived_at: null', 'where: { archived_at: null'],
  ['last workout of anybody', BLK, 'where: { client_id: clientId, completed_at: { not: null } }', 'where: { completed_at: { not: null } }'],
  ['fortnight of anybody', BLK, 'client_id: clientId,\n              scheduled_for: dayMore', 'scheduled_for: dayMore'],
  ['session of another client', BLK, 'coach_id: coachId,\n          client_id: clientId,\n          start_at', 'coach_id: coachId,\n          start_at'],
  ['own workout of anybody', BLK, "where: { user_id: clientId, date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { created_at", "where: { date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { created_at"],
  ['own workout without the scope', BLK, 'workouts\n        ? prisma.workoutSession', 'true\n        ? prisma.workoutSession'],
  ['a title of another coach as an own word', BLK, 'o.exercises.length > 0 || !mayTell(client.coach_id)', '!mayTell(client.coach_id)'],
  ["the own name without the coach's grant", BLK, 'o.exercises.length > 0 || !mayTell(client.coach_id)', 'o.exercises.length > 0'],
  ['an own name outside the fence', BLK, ': fenced(cut(oneLine(o.workout_name), 60))', ': cut(oneLine(o.workout_name), 60)'],
  ['the older of the two workouts', BLK, 'ymd(own.date) > lastDone', 'ymd(own.date) < lastDone'],
  ['the full name does not win', SVC, "answer.kind === 'one' && !full", "answer.kind === 'one'"],
  ['another last name is the client', WHO, 'if (isSomebodyElse(names, said, at, !first)) return NO_FIT;', ''],
  ['the Smith machine is Smith', WHO, 'text.replace(FIXED_TERMS,', 'text.replace(/$^/g,'],
  ['the first of a pair is not checked', NUM, 'return [...first, valueOf(high, highK)]', 'return [valueOf(high, highK)]'],
  ['the reason behind a proposal is not checked', NUM, "reason < 0 ? '' : sentence.slice(at + reason)", "''"],
  ['a plan at the back of the sentence', PC, "(tooLittle || toldLogged) && !planned && !ENDORSED.test(after)", '(tooLittle || toldLogged) && !planned'],
  ['a plan in its clause', PC, "(tooLittle || toldLogged) && !planned && !ENDORSED.test(after)", '(tooLittle || toldLogged) && !ENDORSED.test(after)'],
  ['any low number is a fact', PC, '(tooLittle || toldLogged) && !planned', '!planned'],
  ['a warning is no fact', PC, '(tooLittle || toldLogged) && !planned', 'toldLogged && !planned'],
];

it.each(BREAKS)('%s', (name, file, was, becomes) => {
  const whole = readFileSync(file, 'utf8');
  const places = whole.split(was).length - 1;
  if (places !== 1) say('BREAK-PLACE', [name, places]);
  expect(places).toBe(1);
  const out = '/tmp/ls-r2.json';
  try {
    writeFileSync(file, whole.replace(was, () => becomes));
    spawnSync('npx', ['jest', '--config', 'jest.config.js', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...SPECS], {
      stdio: 'ignore',
      env: { ...process.env, TEST_DATABASE_URL: undefined, JEST_WORKER_ID: undefined },
      timeout: 300_000,
    });
  } finally {
    writeFileSync(file, whole);
  }
  const r = JSON.parse(readFileSync(out, 'utf8'));
  type Case = { status: string; fullName: string };
  const failed: Case[] = r.testResults.flatMap((s: { assertionResults: Case[] }) => s.assertionResults).filter((c: Case) => c.status === 'failed');
  say('BREAK', { name, failed: r.numFailedTests, passed: r.numPassedTests, broken: r.numRuntimeErrorTestSuites, first: failed[0]?.fullName.slice(0, 150) });
});
