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
const PLAN = 'src/packages/drip-fire-at.ts';
const ONLY = 'a client in';
const breaks: Break[] = [
  ['the day and the hour of the coach', PLAN, 'if (found) return {', 'if (found && !clientId) return {', DAYS, ONLY],
  ['the day and the hour of the server', PLAN, "return { zone: found.timeZone, own: found.source !== 'assigned_coach' };", "return { zone: 'UTC', own: true };", DAYS, ONLY],
  ['checked in today by the date of the server', GATE, 'localDate(now, zone)', "localDate(now, 'UTC')", DAYS, ONLY],
  ['the gate does not hold a row planned early', GATE, 'if (!hour || hour <= now) return false;', 'if (hour) return false;', DAYS, ONLY],
  ['when_done does nothing', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', '', DAYS, ONLY],
  ['checked in today is not asked', GATE, '!sendsAnyway((piece ?? row).cadence_payload) &&', 'false &&', DAYS, ONLY],
  ['no questions in the card', CARD, ', ...(await this.asksNow(input))', '', DAYS, ONLY],
];

jest.setTimeout(25 * 60_000);
it.each(breaks)('%s', (...one) => {
  expect(broken(one as Break)).toBeGreaterThan(0);
});
