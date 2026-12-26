// @ts-nocheck
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, writeSync } from 'fs';

const ASKS = 'src/packages/check-in-asks.ts';
const GATE = 'src/packages/text-gate.ts';
const CARD = 'src/packages/asset-resolvers/auto-message.resolver.ts';
const SERVICE = 'src/packages/package-contents.service.ts';
const CONTEXT = 'src/ai/gateway/private-context.service.ts';
const APPROVAL = 'src/ai/gateway/ai-approval.service.ts';
const PLAIN = 'test/check-in-asks.spec.ts';
const KEPT = 'test/rls/check-in-kept-rls.spec.ts';
const DAYS = 'test/rls/package-days-rls.spec.ts';

const breaks = [
  ['nothing undone', ASKS, 'const MAX_TEXT = 200;', 'const MAX_TEXT = 200;', PLAIN, undefined, 0],
  ['the card forgets the own questions', ASKS, '{ ask: asks.ask, own: asks.own }', '{ ask: asks.ask, own: [] }', PLAIN],
  ['the card always asks the four', ASKS, '{ ask: asks.ask, own: asks.own }', '{ own: asks.own }', PLAIN],
  ['send it anyway is not read', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', '', PLAIN],
  ['checked in today is not asked', GATE, '(await checkedInToday(prisma, purchase, now))', 'false', PLAIN],
  ['patch does not look', SERVICE, 'assertAsks(row, cadence?.cadence_payload);', '', PLAIN],
  ['checked in today on the clock of the coach', GATE, 'await clientClock(prisma, user_id, coach_user_id)', 'await clientClock(prisma, coach_user_id, coach_user_id)', DAYS, 'a client in'],
  ['answers are read each by itself', CONTEXT, "[...words, all.join('. '), all.join(' ')]", '[...words]', KEPT, 'ASKS a'],
  ['the list does not know when', APPROVAL, 'given.get(r.id) ?? []', '[]', KEPT, 'ASKS b'],
  ['a false or a null counts the same', APPROVAL, '(@.own[*].value != null)', '(@.own[*].value == null)', KEPT, 'ASKS b'],
];

jest.setTimeout(25 * 60_000);
it.each(breaks)('%s', (name, file, from, to, spec, only, least = 1) => {
  const was = readFileSync(file, 'utf8');
  if (was.split(from).length !== 2) throw new Error(`not once in ${file}: ${from}`);
  writeFileSync(file, was.replace(from, () => to));
  try {
    const config = spec.includes('/rls/') ? ['--config', 'jest.rls.config.js'] : [];
    const args = ['jest', '--ci', '--runInBand', ...config, spec, ...(only ? ['-t', only] : [])];
    const run = spawnSync('npx', args, { encoding: 'utf8', maxBuffer: 1e9 });
    const out = `${run.stdout}\n${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, '');
    const red = [...new Set(out.split('\n').filter((l) => /^ {2}● /.test(l)))];
    writeSync(2, `LSMUT ${name}: ${out.split('\n').find((l) => l.startsWith('Tests:'))}\n${red.map((l) => `LSMUT   ${l.trim()}\n`).join('')}`);
    if (least) expect(red.length).toBeGreaterThanOrEqual(least);
    else expect(red).toEqual([]);
  } finally {
    writeFileSync(file, was);
  }
});
