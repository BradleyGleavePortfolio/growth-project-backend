import { spawnSync } from 'child_process';
import * as fs from 'fs';
jest.setTimeout(20 * 60 * 1000);
const BILL = 'src/billing/billing.service.ts';
const REC = 'src/storefront/checkout-recovery.service.ts';
const TF = 'src/email/templates/payment-failed.hbs';
const TU = 'src/email/templates/checkout-unfinished.hbs';
const M = 'test/money-emails.spec.ts';
const breaks: Array<[string, string, string, string, string[]?]> = [
  ['login page: the start of the address not held', BILL, '/^https:\\/\\/billing', '/https:\\/\\/billing', [M, 'test/coach-billing.controller.spec.ts', 'test/mobile-coach-billing.controller.spec.ts']],
  ['login page: any page of Stripe', BILL, '\\/p\\/login\\//.test(url)', '\\//.test(url)'],
  ['no zone reads as New York', BILL, "zone ?? 'America/Los_Angeles'),\n          failure_reason", "zone ?? 'America/New_York'),\n          failure_reason"],
  ['the day is read again at the sending', BILL, 'failedAt: now,', 'failedAt: new Date(),'],
  ['the amount one cent short', BILL, 'formatMoney(args.amountDueCents,', 'formatMoney(args.amountDueCents - 1,'],
  ['zone of nobody', BILL, 'resolveRecipientTimeZone(this.prisma, args.coachId)', "resolveRecipientTimeZone(this.prisma, 'x')"],
  ['coach name shown as html', TF, '{{recipient_name}}{{/if}}', '{{{recipient_name}}}{{/if}}'],
  ['reason shown as html', TF, '{{failure_reason}}', '{{{failure_reason}}}'],
  ['buyer name shown as html', TU, '{{recipient_name}}{{/if}}', '{{{recipient_name}}}{{/if}}'],
  ['package name shown as html', TU, '{{package_name}}', '{{{package_name}}}'],
  ['second price without a period is not looked at', REC, ' || !second.recurring_interval) return', ') return'],
  ['the two prices change places', REC, '${money(second.recurring_amount_cents)} ${often}, plus ${money(cents)} once', '${money(cents)} ${often}, plus ${money(second.recurring_amount_cents)} once'],
  ['the oldest checkout', REC, "orderBy: { created_at: 'desc' },\n      include", "orderBy: { created_at: 'asc' },\n      include"],
  ['any checkout key counts', REC, "startsWith: 'checkout-recovery:'", "startsWith: ''"],
];
const run = (specs: string[]) => {
  const out = `/tmp/ls-${Date.now()}.json`;
  spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...specs], { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined } });
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  const bad = j.testResults.flatMap((r: any) => r.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
  return `${j.numFailedTests} of ${j.numTotalTests}${j.numRuntimeErrorTestSuites ? ' FILE BROKEN' : ''} | ${bad.slice(0, 2).join(' // ').slice(0, 170)}`;
};
it('breaks', () => {
  const lines = [`BREAK none | ${run([M, 'test/coach-billing.controller.spec.ts', 'test/mobile-coach-billing.controller.spec.ts'])}`];
  for (const [name, file, from, to, specs] of breaks) {
    const was = fs.readFileSync(file, 'utf8');
    if (was.split(from).length !== 2) { lines.push(`BREAK ${name} | NOT APPLIED ${was.split(from).length - 1}`); continue; }
    fs.writeFileSync(file, was.split(from).join(to));
    try { lines.push(`BREAK ${name} | ${run(specs ?? [M])}`); } finally { fs.writeFileSync(file, was); }
  }
  process.stdout.write(lines.join('\n') + '\n');
});
