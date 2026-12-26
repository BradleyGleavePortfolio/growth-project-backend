// Not for the branch: the eight breaks no case of block.spec held, against the whole folder, and two chats at once.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { withRomanEnabled } from '../eval/harness';
import { coachWorld, useClock } from './coach-world';

jest.setTimeout(600_000);
withRomanEnabled();
useClock();
const say = (kind: string, value: unknown) => process.stdout.write(`LSOUT ${kind} ${JSON.stringify(value)}\n`);
const BLK = 'src/roman/context/roman-coach-client-block.ts';
const SVC = 'src/roman/context/roman-coach-client.service.ts';
const DIR = 'test/roman/coach-client/';
const SPECS = ['turn', 'block', 'numbers', 'find-client'].map((n) => `${DIR}${n}.spec.ts`);
const MUTANTS: [string, string, string, string][] = [
  ['nothing changed (control)', BLK, 'export async function readCoachClientBlock', 'export async function readCoachClientBlock'],
  ['held back is not heard', SVC, '!heldBack &&\n', ''],
  ['food of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -6))', 'date: { gte: dateOnly(addDays(today, -6))'],
  ['weights of anybody', BLK, 'where: { user_id: clientId, date: { lte: dateOnly(today) } }', 'where: { date: { lte: dateOnly(today) } }'],
  ['check-ins of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -29))', 'date: { gte: dateOnly(addDays(today, -29))'],
  ['targets of anybody', BLK, 'where: { client_id: clientId, archived_at: null', 'where: { archived_at: null'],
  ['last workout of anybody', BLK, 'where: { client_id: clientId, completed_at: { not: null } }', 'where: { completed_at: { not: null } }'],
  ['fortnight of anybody', BLK, 'client_id: clientId,\n              scheduled_for: dayMore', 'scheduled_for: dayMore'],
  ['session of another client', BLK, 'coach_id: coachId,\n          client_id: clientId,\n          start_at', 'coach_id: coachId,\n          start_at'],
];

it('two chats at once: each model call holds its own client and question', async () => {
  const w = coachWorld();
  await Promise.all([
    w.ask('How is Sarah doing?', { chat: 'c1', reply: 'one' }),
    w.ask('How is Ben doing?', { chat: 'c2', reply: 'two' }),
  ]);
  const calls = w.model.calls.map(({ body }) => ({
    block: String(body.system).split('# CLIENT IN QUESTION\n')[1]?.slice(0, 9),
    asked: JSON.stringify(body.messages),
  }));
  say('AT-ONCE', calls);
  expect(calls).toHaveLength(2);
  for (const [first, other] of [['Sarah', 'Ben'], ['Ben', 'Sarah']]) {
    const own = calls.filter((c) => c.asked.includes(`How is ${first}`));
    expect(own).toHaveLength(1);
    expect(own[0].block?.startsWith(first)).toBe(true);
    expect(own[0].asked).not.toContain(other);
  }
});

it.each(MUTANTS)('%s', (name, file, was, becomes) => {
  const whole = readFileSync(file, 'utf8');
  expect(whole.split(was).length).toBe(2);
  const out = `/tmp/ls-extra.json`;
  try {
    writeFileSync(file, whole.replace(was, () => becomes));
    spawnSync('npx', ['jest', '--config', 'jest.config.js', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...SPECS], {
      ...{ stdio: 'ignore', env: { ...process.env, JEST_WORKER_ID: undefined }, timeout: 300_000 },
    });
  } finally {
    writeFileSync(file, whole);
  }
  const r = JSON.parse(readFileSync(out, 'utf8'));
  say('SURVIVOR', { name, failed: r.numFailedTests, passed: r.numPassedTests, broken: r.numRuntimeErrorTestSuites });
});
