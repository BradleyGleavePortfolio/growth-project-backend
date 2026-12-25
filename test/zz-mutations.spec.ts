// @ts-nocheck
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

type Break = [name: string, file: string, from: string, to: string, spec: string, only?: string];
const ASKS = 'src/packages/check-in-asks.ts';
const GATE = 'src/packages/text-gate.ts';
const CARD = 'src/packages/asset-resolvers/auto-message.resolver.ts';
const SERVICE = 'src/packages/package-contents.service.ts';
const CONTEXT = 'src/ai/gateway/private-context.service.ts';
const APPROVAL = 'src/ai/gateway/ai-approval.service.ts';
const GIVEN = 'src/check-ins/check-in-questions.ts';

function broken([name, file, from, to, spec, only]: Break) {
  const was = readFileSync(file, 'utf8');
  if (was.split(from).length !== 2) throw new Error(`not once in ${file}: ${from}`);
  writeFileSync(file, was.replace(from, () => to));
  try {
    const config = spec.includes('/rls/') ? ['--config', 'jest.rls.config.js'] : [];
    const args = ['jest', '--ci', '--runInBand', ...config, spec, ...(only ? ['-t', only] : [])];
    const run = spawnSync('npx', args, { encoding: 'utf8', maxBuffer: 1e9 });
    const out = `${run.stdout}\n${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, '');
    const red = [...new Set(out.split('\n').filter((l) => /^ {2}● /.test(l)))];
    const count = out.split('\n').find((l) => l.startsWith('Tests:'));
    process.stdout.write(`MUT ${name}: ${count}\n${red.map((l) => `MUT   ${l.trim()}\n`).join('')}`);
    return red.length;
  } finally {
    writeFileSync(file, was);
  }
}

const MINE = 'test/check-in-asks.spec.ts';
const DRAFT = 'test/checkin-draft-be.spec.ts';
const breaks: Break[] = [
  ['nothing broken', ASKS, "const MAX_TEXT = 200;", "const MAX_TEXT = 200; ", MINE],
  ['1 on a message too', ASKS, 'if (!isCheckIn(piece)) {', 'if (false) {', MINE],
  ['1 not on patch', SERVICE, 'assertAsks(row, cadence?.cadence_payload);', '', MINE],
  ['1 not on attach', SERVICE, 'assertAsks(input, input.cadence_payload);', '', MINE],
  ['1 another code on attach', SERVICE, " || i.path[1] === 'check_in'", '', MINE],
  ['2 twice', ASKS, ".refine(noneTwice, 'Each thing can be asked once.')", '', MINE],
  ['2 any order', ASKS, '.transform((ask) => DAILY_ASKS.filter((name) => ask.includes(name)))', '', MINE],
  ['2 eleven', ASKS, '.max(MAX_OWN_QUESTIONS, `A check-in has at most ${MAX_OWN_QUESTIONS} questions of your own.`)', '', MINE],
  ['2 201 letters', ASKS, '.max(MAX_TEXT, LINE)', '', MINE],
  ['2 no trim', ASKS, '.trim()', '', MINE],
  ['2 two lines', ASKS, '.refine((text) => !NOT_ONE_LINE.test(text), LINE)', '', MINE],
  ['2 nothing asked', ASKS, 'if (asks.ask.length + asks.own.length === 0) {', 'if (false) {', MINE],
  ['3 a new id at each save', ASKS, '            id,\n            kind,', '            id: id && randomUUID().slice(0, 8),\n            kind,', MINE],
  ['3 two alike', ASKS, 'noneTwice(own.flatMap(({ id }) => id ?? []))', 'true', MINE],
  ['3 any id', ASKS, ".regex(/^[A-Za-z0-9]{8}$/, 'A question has an id that is not known.')", '', MINE],
  ['4 the choice does nothing', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', '', MINE],
  ['4 the choice as it was when bought', GATE, '(piece ?? row).cadence_payload', 'row.cadence_payload', MINE],
  ['4 always sent', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', 'false &&', MINE],
  ['4 the choice lifts every step', GATE, "  if (piece?.removed_at) return", "  if (sendsAnyway((piece ?? row).cadence_payload)) return row;\n  if (piece?.removed_at) return", MINE],
  ['5 nothing in the card', CARD, ', ...(await this.asksNow(input))', '', MINE],
  ['5 untouched asks nothing', ASKS, '{ ask: asks.ask, own: asks.own } : {}', '{ ask: asks.ask, own: asks.own } : { ask: [], own: [] }', MINE],
  ['5 the unknown word let through', ASKS, 'asks.own.forEach(({ text }) => refuseWords(text));', '', MINE],
  ['5 the first name let through', 'src/packages/message-words.ts', 'if (FIRST_NAME.has(bare) || (curly !== undefined && bare))', 'if (!FIRST_NAME.has(bare) && curly !== undefined && bare)', MINE],
  ['b the draft does not know when', CONTEXT, 'checkInSent(row, givenAt(row.answers))', 'checkInSent(row, [])', DRAFT, 'ASKS b'],
  ['b the list does not know when', APPROVAL, 'checkInSent(r, given.get(r.id) ?? [])', 'checkInSent(r, [])', DRAFT, 'ASKS b'],
];

jest.setTimeout(20 * 60_000);
it.each(breaks)('%s', (...one) => {
  const red = broken(one as Break);
  if (one[0] === 'nothing broken') expect(red).toBe(0);
  else expect(red).toBeGreaterThan(0);
});
