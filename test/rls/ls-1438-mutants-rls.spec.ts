// LS lens, #1438: one line undone at a time on the joined tree; a named case has to turn red.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

jest.setTimeout(1_400_000);
const C = 'test/roman/coach-client/';
const T = `${C}turn.spec.ts`;
const B = `${C}block.spec.ts`;
const N = `${C}numbers.spec.ts`;
const E = 'test/account-deletion/roman-coach-answers-erasure.spec.ts';
const X = 'test/data-export-roman-coach-answers.spec.ts';
const SVC = 'src/roman/context/roman-coach-client.service.ts';
const BLK = 'src/roman/context/roman-coach-client-block.ts';
const RS = 'src/roman/roman.service.ts';
const NUM = 'src/roman/guardrails/roman-coach-numbers.ts';
const PC = 'src/roman/guardrails/roman-post-check.ts';

type Mutant = [string, string, string, string, string[]];
const MUTANTS: Mutant[] = [
  ['roster is everybody', SVC, 'where: { id: { in: ids } }, select', 'where: {}, select', [T]],
  ['AI help is not asked', SVC, "(await this.egress.consentedClients([client.id], 'base', 'coach')).has(client.id)", 'true', [T]],
  ['held back is not heard', SVC, '!heldBack &&\n', '', [T]],
  ['no audit row', SVC, 'void this.audit.write({', 'void ((_: unknown) => 0)({', [T]],
  ['the send names no client', RS, "sendSubject: inQuestion\n", 'sendSubject: false as boolean && inQuestion\n', [T]],
  ['a grant gone at the send fails the turn', RS, 'heldBack = inQuestion !== null && err instanceof AiConsentRequiredException;', 'heldBack = false;', [T]],
  ['an answer about another client goes again', RS, 'return mark.about === about && !mark.held ? m.content : ROMAN_EARLIER_CLIENT_ANSWER;', 'return m.content;', [T]],
  ['the names of a question back go again', RS, 'if (Array.isArray(mark.about)) return ROMAN_EARLIER_CLIENT_QUESTION;', 'if (Array.isArray(mark.about)) return m.content;', [T]],
  ['the answer has no mark', RS, '...(inQuestion ? { copilot: { about: inQuestion.about } } : {}),', '', [T]],
  ['the held answer has no mark', RS, '...(held?.about ? { copilot: { about: held.about, held: true as const } } : {}),', '', [T]],
  ['numbers are not checked', RS, 'inQuestion && !checked.rewritten\n', 'false as boolean && inQuestion && !checked.rewritten\n', [T]],
  ['a number of any unit stands', NUM, 'k.unit === unit && near', 'near', [N]],
  ['every sentence proposes', NUM, 'PROPOSES.test(part) || ', 'true || ', [N]],
  ['workouts without the scope', BLK, 'const workouts = may.has(ConsentScope.FITNESS_WORKOUTS);', 'const workouts = true;', [B]],
  ['food without the scope', BLK, 'const food = may.has(ConsentScope.FITNESS_FOOD_MACROS);', 'const food = true;', [B]],
  ['weight without the scope', BLK, 'const body = may.has(ConsentScope.FITNESS_BODY_METRICS);', 'const body = true;', [B]],
  ['check-ins without the scope', BLK, 'const habits = may.has(ConsentScope.FITNESS_HABITS_PROGRESS);', 'const habits = true;', [B]],
  ['food of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -6))', 'date: { gte: dateOnly(addDays(today, -6))', [B]],
  ['weights of anybody', BLK, 'where: { user_id: clientId, date: { lte: dateOnly(today) } }', 'where: { date: { lte: dateOnly(today) } }', [B]],
  ['check-ins of anybody', BLK, 'user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -29))', 'date: { gte: dateOnly(addDays(today, -29))', [B]],
  ['targets of anybody', BLK, 'where: { client_id: clientId, archived_at: null', 'where: { archived_at: null', [B]],
  ['last workout of anybody', BLK, 'where: { client_id: clientId, completed_at: { not: null } }', 'where: { completed_at: { not: null } }', [B]],
  ['fortnight of anybody', BLK, 'client_id: clientId,\n              scheduled_for: dayMore', 'scheduled_for: dayMore', [B]],
  ['session of another coach', BLK, 'coach_id: coachId,\n          client_id: clientId,\n          start_at', 'client_id: clientId,\n          start_at', [B]],
  ['session of another client', BLK, 'coach_id: coachId,\n          client_id: clientId,\n          start_at', 'coach_id: coachId,\n          start_at', [B]],
  ['an alert of a chat with Roman shows', BLK, "type.startsWith('community_')", 'type.length > 0', [B]],
  ['the alert shows to an assistant coach', BLK, 'if (alert && client.coach_id === coachId)', 'if (alert)', [B]],
  ['a note with a safety class is quoted', BLK, "classifySafety(note).class === 'normal'", "classifySafety(note).class !== 'x'", [B]],
  ['a note stands outside the fence', BLK, 'fenceUntrusted(words).replace', '`"${words}"`.replace', [B]],
  ["another coach's title goes", BLK, 'r.assigned_by_coach_id === coachId || allowing.has(r.assigned_by_coach_id)', 'true', [B]],
  ['deletion of the first kind of mark only', 'src/account-deletion/account-deletion.manifest.ts', `"copilot" -> 'about' @> to_jsonb`, `"copilot" -> 'about' = to_jsonb`, [E]],
  ['the export holds the text', 'src/data-export/data-export.service.ts', 'storedAboutOf(copilot) ? { ...shown, content: null } : shown', 'shown', [X]],
  ['the logged number is no fact', PC, "? 'what was logged'", '? hit', [N]],
  ['a plan is no order', PC, 'return `should eat ${hit} a day`;', 'return hit;', [N]],
];

type Case = { status: string; fullName: string };
function run(name: string, args: string[]): { failed: string[]; total: number; ms: number; suites: string[] } {
  const out = `/tmp/ls-${name}.json`;
  const from = Date.now();
  spawnSync('npx', ['jest', '--config', 'jest.config.js', '--ci', '--json', `--outputFile=${out}`, ...args], {
    stdio: 'ignore',
    env: { ...process.env, TEST_DATABASE_URL: undefined, JEST_WORKER_ID: undefined },
    timeout: 900_000,
  });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const cases: Case[] = r.testResults.flatMap((s: { assertionResults: Case[] }) => s.assertionResults);
  return {
    failed: cases.filter((c) => c.status === 'failed').map((c) => c.fullName),
    total: cases.filter((c) => c.status !== 'pending').length,
    ms: Date.now() - from,
    suites: r.testResults.filter((s: { status: string }) => s.status === 'failed').map((s: { name: string; message: string }) => `${s.name}: ${s.message.slice(0, 1500)}`),
  };
}
const say = (kind: string, value: unknown) => process.stdout.write(`LSOUT ${kind} ${JSON.stringify(value)}\n`);

it('the whole of test/roman, the deletion and the export on the joined tree', () => {
  const r = run('base', ['test/roman', 'test/account-deletion', 'test/data-export', 'test/copilot', E, X]);
  say('BASE', r);
  expect(r.failed).toEqual([]);
  expect(r.suites).toEqual([]);
});

it.each(MUTANTS)('%s', (name, file, was, becomes, specs) => {
  const whole = readFileSync(file, 'utf8');
  if (whole.split(was).length !== 2) say('MUTANT-PLACE', [name, whole.split(was).length - 1]);
  expect(whole.split(was).length).toBe(2);
  let r;
  try {
    writeFileSync(file, whole.replace(was, () => becomes));
    r = run('mutant', ['--runInBand', ...specs]);
  } finally {
    writeFileSync(file, whole);
  }
  say('MUTANT', { name, failed: r.failed.length, total: r.total, first: r.failed[0] ?? null, broken: r.total === 0 ? r.suites : [] });
  expect(r.failed.length).toBeGreaterThan(0);
});
