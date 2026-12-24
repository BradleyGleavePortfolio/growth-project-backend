// LS round 1: my own breaks of the changed lines, each through the covering suites on a patched copy.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, rmSync } from 'fs';

const C = 'src/invite-codes/invite-codes.controller.ts';
const T = 'src/invite-codes/coach-code-tools.service.ts';
const R = 'src/invite-codes/share-readiness.ts';
const H = 'src/public-pages/help-pages.html.ts';
const breaks: Array<[string, string, string, string]> = [
  ['01 the link says false always', C, 'true, // the link always takes new clients', 'false,'],
  ['02 the link asks about the code, not the coach', C, 'this.connect, profile.user_id, [', 'this.connect, profile.invite_code, ['],
  ['03 one account read for every code', T, 'const needs = await shareNeedsGetPaid(this.prisma, this.connect, scope.tenantId, takes);', 'const needs = (await Promise.all(takes.map((t) => shareNeedsGetPaid(this.prisma, this.connect, scope.tenantId, [t])))).flat();'],
  ['04 rotate of the link loses the old one', T, 'previous: prev ?? null, replayed', 'previous: null as typeof prev | null, replayed'],
  ['05 a failed read says true', R, '    return takesNewClients.map(() => undefined);\n  }\n}', '    return takesNewClients.map(() => true);\n  }\n}'],
  ['06 the warning carries the message', R, 'err.name', 'err.message'],
  ['07 every code gets the answer of the first', T, 'share_needs_get_paid: needs[i] }', 'share_needs_get_paid: needs[i * 0] }'],
  ['08 the looser rule, charges and payouts only', R, 'isConnectAccountReadyForSale(await readinessRow(saved, connect))', '((r) => r.charges_enabled && r.payouts_enabled && !r.deauthorized_at && isConnectAccountReadyForSale === isConnectAccountReadyForSale)(await readinessRow(saved, connect))'],
  ['09 a ready coach asks Stripe too', R, 'await readinessRow(saved, connect)', '(connect ? (await connect.freshAccountForCoach(coachId)).row : null) ?? (await readinessRow(saved, connect))'],
  ['10 a refusal slips into create', T, 'const label = cleanLabel(input.label);', "if ((await shareNeedsGetPaid(this.prisma, this.connect, scope.tenantId, [true]))[0]) throw new ConflictException('GET_PAID_FIRST');\n    const label = cleanLabel(input.label);"],
  ['11 First client says the old sentence', H, 'Check Settings \u2192 Packages and Payouts (Stripe Connect): invites can be shared once Get paid setup is finished.', 'If offering a paid package, check Settings \u2192 Packages and Payouts (Stripe Connect).'],
];
describe('LS breaks', () => {
  it.each(breaks)('%s', (name, file, from, to) => {
    const was = readFileSync(file, 'utf8');
    expect(was.split(from)).toHaveLength(2);
    writeFileSync(file, was.replace(from, () => to));
    let out = '';
    try {
      execFileSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=ls-out.json', 'test/invite-get-paid-be.spec.ts', 'test/help-pages.spec.ts'], { stdio: 'pipe' });
      out = 'GREEN';
    } catch {
      out = 'RED';
    } finally {
      writeFileSync(file, was);
    }
    const r = JSON.parse(readFileSync('ls-out.json', 'utf8'));
    rmSync('ls-out.json');
    const failed = r.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    const broke = r.testResults.filter((s: any) => s.message && !s.assertionResults.length).map((s: any) => s.message.slice(0, 400));
    console.log(`LS-BREAK ${name} | ${out} | failed ${r.numFailedTests} passed ${r.numPassedTests} suites that did not run ${r.numRuntimeErrorTestSuites} | ${[...new Set(failed)].slice(0, 6).join(' ;; ')} ${broke.join(' ')}`);
    expect(out).toBe('RED');
    expect(r.numRuntimeErrorTestSuites).toBe(0);
  }, 240_000);
});
