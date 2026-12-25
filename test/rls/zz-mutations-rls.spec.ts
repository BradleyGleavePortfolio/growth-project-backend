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

const DAYS = 'test/rls/package-days-rls.spec.ts';
const KEPT = 'test/rls/check-in-kept-rls.spec.ts';
const TWO = "[...words, all.join('. '), all.join(' ')]";
const breaks: Break[] = [
  ['5 the card from the row of the purchase, not the piece as it is now', CARD, `.coachPackageContent.findUnique({
      where: { id: pieceId },`, `.scheduledDrop.findFirst({
      where: { content_id: pieceId },`, DAYS, 'CHECKIN-ASKS-BE'],
  ['5 nothing in the card', CARD, ', ...(await this.asksNow(input))', '', DAYS, 'CHECKIN-ASKS-BE'],
  ['4 the choice does nothing', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', '', DAYS, 'CHECKIN-ASKS-BE'],
  ['14b a question in a log line', CARD, 'return asksOnCard(piece?.cadence_payload);', 'this.logger.debug(JSON.stringify(piece));\n    return asksOnCard(piece?.cadence_payload);', DAYS, 'CHECKIN-ASKS-BE'],
  ['a each by itself, as before', CONTEXT, TWO, '[...words]', KEPT, 'CHECKIN-SAFE-BE'],
  ['a not as sentences', CONTEXT, TWO, "[...words, all.join(' ')]", KEPT, 'CHECKIN-SAFE-BE'],
  ['a not in one breath', CONTEXT, TWO, "[...words, all.join('. ')]", KEPT, 'CHECKIN-SAFE-BE'],
  ['a without the note', CONTEXT, 'note ? [note, ...words] : words', 'words', KEPT, 'CHECKIN-SAFE-BE'],
  ['b the draft does not know when', CONTEXT, 'checkInSent(row, givenAt(row.answers))', 'checkInSent(row, [])', KEPT, 'CHECKIN-SAFE-BE'],
  ['b empty answers count too', GIVEN, '(fields(a).value ?? null) !== null', 'a !== null', KEPT, 'CHECKIN-SAFE-BE'],
  ['c the answers in a warning beside the refusal', CONTEXT, "throw new UnprocessableEntityException({\n        code: 'CHECK_IN_NEEDS_COACH',", "new Logger('x').warn(JSON.stringify(row));\n      throw new UnprocessableEntityException({\n        code: 'CHECK_IN_NEEDS_COACH',", KEPT, 'CHECKIN-SAFE-BE'],
];

jest.setTimeout(25 * 60_000);
it.each(breaks)('%s', (...one) => {
  expect(broken(one as Break)).toBeGreaterThan(0);
});
