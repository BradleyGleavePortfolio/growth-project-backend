import { spawnSync } from 'child_process';
import * as fs from 'fs';
jest.setTimeout(20 * 60 * 1000);
const MAIL = ['test/money-emails.spec.ts'];
const TPL = ['test/money-emails.spec.ts', 'test/email-template-links.spec.ts', 'test/email.service.spec.ts', 'test/email-reply-to.spec.ts', 'test/app-name-in-emails.spec.ts'];
const BILL = 'src/billing/billing.service.ts';
const REC = 'src/storefront/checkout-recovery.service.ts';
const TF = 'src/email/templates/payment-failed.hbs';
const TU = 'src/email/templates/checkout-unfinished.hbs';
const DUN = 'src/checkout/dunning.service.ts';
const breaks: [string, string, string, string, string[]][] = [
  ['A: the day taken out of the sender', BILL, "          attempted_at: formatLongDay(args.failedAt, zone ?? 'America/Los_Angeles'),\n", '', TPL],
  ['A: the amount given under its old name', BILL, 'amount_display: formatMoney(args.amountDueCents', 'amount_due_display: formatMoney(args.amountDueCents', TPL],
  ['A: the reason given under its old name', BILL, 'failure_reason: args.reason', 'reason: args.reason', TPL],
  ['B: the name of the package taken out of the sender', REC, '          package_name: snapshot.name || checkout.package.name,\n', '', TPL],
  ['B: the price taken out of the sender', REC, '          amount_display: this.priceText(snapshot, checkout.package),\n', '', TPL],
  ['B: the link given under its old name', REC, 'resume_url: link', 'billing_portal_url: link', TPL],
  ['A: a name nobody gives, added to the template between two words', TF, 'TGP Fitness coach plan', 'TGP Fitness {{plan_name}} coach plan', TPL],
  ['B: a name nobody gives, added to the template with words', TU, '</strong>{{/if}}. You can', '</strong>{{/if}} from {{coach_name}}. You can', TPL],
  ['B: a line under an if of a name nobody gives', TU, '    <p>If you did not', '    {{#if coach_name}}<p>Your coach is {{coach_name}}.</p>{{/if}}\n    <p>If you did not', TPL],
  ['login page: any address that holds the right one', BILL, '/^https:\\/\\/billing', '/https:\\/\\/billing', [...MAIL, 'test/coach-billing.controller.spec.ts', 'test/mobile-coach-billing.controller.spec.ts']],
  ['A: a reply no longer goes to support', 'src/email/email.service.ts', "  'payment-failed',\n", '', TPL],
  ['B: both parts, the first price first', REC, '`${money(second.recurring_amount_cents)} ${often}, plus ${money(cents)} once`', '`${money(cents)} once, plus ${money(second.recurring_amount_cents)} ${often}`', MAIL],
  ['B: the period of the second price from the first', REC, 'cadence(second.recurring_interval, Number(second.recurring_interval_count))', 'cadence(second.recurring_interval, Number(interval_count))', MAIL],
  ['reminder outside the steps: the urgent text', DUN, 'EmailTemplateKey.PAYMENT_REMINDER_SOFT,\n          replyTo', 'EmailTemplateKey.PAYMENT_REMINDER_URGENT,\n          replyTo', MAIL],
  ['other senders: the reminders lose the amount', DUN, "      amount_display: formatCurrency(amount, purchase.currency ?? 'usd'),\n", '', [...TPL, 'test/dunning.service.spec.ts']],
  ['other senders: the reminders lose the day of the end', DUN, '      cancellation_date: cancellation ? cancellation.toISOString().slice(0, 10) : null,\n', '', [...TPL, 'test/dunning.service.spec.ts']],
  ['other senders: the trial notice loses the day', 'src/packages/trials/trial-notice.service.ts', '            trial_end_date: copy.dateLabel,\n', '', [...TPL, 'test/b-trials-notice-and-webhook.spec.ts', 'test/lo-1193-web-trial-notice.spec.ts']],
  ['other senders: the won dispute loses the day', 'src/checkout/dispute-won-alert.service.ts', '        day: (sale?.created_at ?? created_at).toISOString().slice(0, 10),\n', '', [...TPL, 'test/dispute-won-alert.spec.ts']],
  ['other senders: the invite loses the day it ends', 'src/invite-codes/invite-codes.service.ts', '        expires_at: expiresAtDisplay,\n', '', [...TPL, 'test/invite-bulk-email.spec.ts']],
];
const run = (specs: string[]) => {
  spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/one.json', ...specs], { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined }, maxBuffer: 1 << 28 });
  const j = JSON.parse(fs.readFileSync('/tmp/one.json', 'utf8'));
  fs.rmSync('/tmp/one.json');
  type T = { name: string; message: string; assertionResults: { status: string; title: string; failureMessages: string[] }[] };
  const bad = (j.testResults as T[]).flatMap((t) => t.assertionResults.filter((a) => a.status === 'failed').map((a) => ({ file: t.name.split('/').pop(), ...a })));
  const why = (bad[0]?.failureMessages[0] ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter((l) => /^\s*[-+] /.test(l)).slice(0, 6).join(' ~ ');
  return { n: j.numFailedTests as number, all: j.numTotalTests as number, files: j.numTotalTestSuites as number, broken: j.numRuntimeErrorTestSuites as number, where: [...new Set(bad.map((b) => b.file))].join(' '), first: bad[0]?.title ?? '', why };
};
it('breaks of the LO lens', () => {
  const out: string[] = [];
  const say = (name: string, r: ReturnType<typeof run>) => out.push(`BREAK ${r.n > 0 ? 'RED' : 'GREEN'} | ${name} | ${r.n} of ${r.all} in ${r.files} files${r.broken ? ` (${r.broken} broken)` : ''} | ${r.where} | ${r.first} | ${r.why.slice(0, 300)}`);
  const all = [...new Set(breaks.flatMap((b) => b[4]))];
  say('none', run(all));
  for (const [name, file, from, to, specs] of breaks) {
    const src = fs.readFileSync(file, 'utf8');
    const hits = src.split(from).length - 1;
    if (hits !== 1) { out.push(`BREAK NOT MADE | ${name} | ${hits} places`); continue; }
    fs.writeFileSync(file, src.split(from).join(to));
    try { say(name, run(specs)); } finally { fs.writeFileSync(file, src); }
  }
  process.stdout.write(`\n${out.join('\n')}\n`);
});
