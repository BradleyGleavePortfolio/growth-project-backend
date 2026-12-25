import { spawnSync } from 'child_process';
import * as fs from 'fs';
jest.setTimeout(20 * 60 * 1000);
const MAIL = 'test/money-emails.spec.ts';
const BILL = 'src/billing/billing.service.ts';
const REC = 'src/storefront/checkout-recovery.service.ts';
const MS = 'src/email/email.service.ts';
const TF = 'src/email/templates/payment-failed.hbs';
const TU = 'src/email/templates/checkout-unfinished.hbs';
type B = [string, string, string | RegExp, string, string?];
const breaks: B[] = [
  ['A name: there again', BILL, 'user?.name || null', "user?.name || 'there'"],
  ['A amount without formatMoney', BILL, 'formatMoney(args.amountDueCents, args.currency)', '(args.amountDueCents / 100).toFixed(2)'],
  ['A currency of the invoice not passed', BILL, "currency: inv?.currency ?? 'usd',\n      failedAt", "currency: 'usd',\n      failedAt"],
  ['A day: the moment of sending', BILL, 'formatLongDay(args.failedAt', 'formatLongDay(new Date()'],
  ['A no zone on file is UTC', BILL, "zone ?? 'America/Los_Angeles'),\n          failure_reason", "zone ?? 'UTC'),\n          failure_reason"],
  ['A zone of the coach not asked', BILL, "const zone = await resolveRecipientTimeZone(this.prisma, args.coachId);", 'const zone: string | null = null;'],
  ['A made-up reason', BILL, 'failure_reason: args.reason,', "failure_reason: args.reason ?? 'Your card was declined.',"],
  ['A no login page', BILL, 'billing_portal_url: portalLoginUrl()', 'billing_portal_url: null'],
  ['A login page not checked', BILL, 'billing_portal_url: portalLoginUrl()', 'billing_portal_url: process.env.STRIPE_CUSTOMER_PORTAL_LOGIN_URL'],
  ['login page: the check of the address gone', BILL, /return url && \S+\.test\(url\) \? url : null;/, 'return url || null;'],
  ['login page: spaces stay', BILL, 'PORTAL_LOGIN_URL?.trim();', 'PORTAL_LOGIN_URL;'],
  ['portal route no longer asks for the login page', BILL, 'const fallbackUrl = portalLoginUrl();', 'const fallbackUrl: string | null = null;', 'test/coach-billing.controller.spec.ts'],
  ['A subject', MS, "'payment-failed': 'Your payment did not go through'", "'payment-failed': 'We could not process your payment'"],
  ['B subject', MS, "'Your checkout is not finished yet'", "'Your subscription payment is due soon'"],
  ['B reply goes nowhere', MS, "  'checkout-unfinished',\n]", ']'],
  ['formatLongDay without the zone', 'src/notifications/local-time.ts', "timeZone: tz,\n      year: 'numeric',\n      month: 'long'", "year: 'numeric',\n      month: 'long'", 'test/notification-local-time.spec.ts'],
  ['formatLongDay with a short month', 'src/notifications/local-time.ts', "month: 'long',\n      day: 'numeric'", "month: 'short',\n      day: 'numeric'", 'test/notification-local-time.spec.ts'],
  ['reminder outside the steps: the renewal text', 'src/checkout/dunning.service.ts', 'EmailTemplateKey.PAYMENT_REMINDER_SOFT,\n          replyTo', 'EmailTemplateKey.PAYMENT_REMINDER,\n          replyTo'],
  ['the same, the list of emails nothing sends', 'src/checkout/dunning.service.ts', 'EmailTemplateKey.PAYMENT_REMINDER_SOFT,\n          replyTo', 'EmailTemplateKey.PAYMENT_REMINDER,\n          replyTo', 'test/email-template-links.spec.ts'],
  ['B the old template', REC, 'EmailTemplateKey.CHECKOUT_UNFINISHED', 'EmailTemplateKey.PAYMENT_REMINDER'],
  ['B count by the old template too', REC, "        idempotency_key: { startsWith: 'checkout-recovery:' },", "        template_key: 'payment-reminder',\n        idempotency_key: { startsWith: 'checkout-recovery:' },"],
  ['B count by the new template too', REC, "        idempotency_key: { startsWith: 'checkout-recovery:' },", "        template_key: 'checkout-unfinished',\n        idempotency_key: { startsWith: 'checkout-recovery:' },"],
  ['B count without the key', REC, "        idempotency_key: { startsWith: 'checkout-recovery:' },\n", ''],
  ['B name of the buyer', REC, 'recipient_name: checkout.guest_name', 'recipient_name: null'],
  ['B package as it is now', REC, 'snapshot.name || checkout.package.name', 'checkout.package.name'],
  ['B no name kept', REC, 'snapshot.name || checkout.package.name', 'snapshot.name'],
  ['B nothing kept', REC, '(checkout.package_snapshot ?? {})', '(checkout.package_snapshot)'],
  ['B link', REC, 'resume_url: link', "resume_url: ''"],
  ['B price of nothing is shown', REC, ' || !(cents > 0)', ''],
  ['B a price that is no number', REC, "typeof cents !== 'number' || !(cents > 0)", '!cents'],
  ['B currency of the checkout', REC, "typeof currency === 'string' ? currency : 'usd'", "'usd'"],
  ['B a plan reads as paid once', REC, "if (billing_type === 'recurring') {", 'if (false) {'],
  ['B a plan without its period', REC, "      if (typeof interval !== 'string') return null;\n", ''],
  ['B every 3 months', REC, 'Number(interval_count)', '1'],
  ['B second price left out', REC, 'if (!second.recurring_amount_cents || !second.recurring_interval) return', 'return'],
  ['B second price of nothing', REC, '!second.recurring_amount_cents || ', ''],
  ['B second price every 3 months', REC, 'Number(second.recurring_interval_count)', '1'],
  ['B first price left out', REC, ', plus ${money(cents)} once', ''],
  ['B second price not read', REC, '            recurring_amount_cents: true,\n', ''],
  ['B its period not read', REC, '            recurring_interval: true,\n', ''],
  ['B its count not read', REC, '            recurring_interval_count: true,\n', ''],
  ['B name not read', REC, '            name: true,\n            recurring', '            recurring'],
  ['cadence', 'src/storefront/pay-page.html.ts', 'every ${n} ${i}s` : `a ${i}`);\nconst period', 'every ${n} ${i}` : `a ${i}`);\nconst period'],
  ...[TF, TU].flatMap((f): B[] =>
    fs.readFileSync(f, 'utf8').split('\n').filter((l) => /^\s*<(h1|p|a)\b/.test(l) && !/margin: 24px 0;">$/.test(l))
      .map((l): B => [`line of ${f.split('/').pop()}: ${l.replace(/<[^>]*>/g, '').trim().slice(0, 50)}`, f, `${l}\n`, '']),
  ),
  ['A line without a reason', TF, /\{\{#if failure_reason\}\}([\s\S]*?)\{\{\/if\}\}/, '$1'],
  ['A button without an address', TF, '{{#if billing_portal_url}}', '{{#if amount_display}}'],
  ['A name in the greeting', TF, '{{#if recipient_name}} {{recipient_name}}{{/if}}', ' {{recipient_name}}'],
  ['A button without its address', TF, 'href="{{billing_portal_url}}"', 'href=""'],
  ['B a price always', TU, /\{\{#if amount_display\}\}(.*?)\{\{\/if\}\}/, '$1'],
  ['B a name shown as html', TU, '{{package_name}}', '{{{package_name}}}'],
];
const failed = (spec: string) => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/one.json', spec], { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined } });
  const j = JSON.parse(fs.readFileSync('/tmp/one.json', 'utf8'));
  fs.rmSync('/tmp/one.json');
  return { n: j.numFailedTests as number, all: j.numTotalTests as number, broken: j.numRuntimeErrorTestSuites as number, first: j.testResults[0].assertionResults.filter((a: { status: string }) => a.status === 'failed').map((a: { title: string }) => a.title).slice(0, 2), code: r.status };
};
it('every change undone once', () => {
  const out: string[] = [];
  const say = (name: string, r: ReturnType<typeof failed>) => out.push(`BREAK ${r.n > 0 ? 'RED' : 'GREEN'} | ${name} | ${r.n} of ${r.all}${r.broken ? ' (file broken)' : ''} | ${r.first.join(' // ').slice(0, 160)}`);
  say('none', failed(MAIL));
  const old = fs.readdirSync('breaks/old');
  const now = old.map((f) => fs.readFileSync(f.split('+').join('/'), 'utf8'));
  old.forEach((f) => fs.copyFileSync(`breaks/old/${f}`, f.split('+').join('/')));
  const back = failed(MAIL);
  say('the source of main', back);
  out.push(`main fails: ${back.n}`);
  old.forEach((f, i) => fs.writeFileSync(f.split('+').join('/'), now[i]));
  for (const [name, file, from, to, spec] of breaks.filter((b) => b[0] === 'B a name shown as html')) {
    const src = fs.readFileSync(file, 'utf8');
    const hits = typeof from === 'string' ? src.split(from).length - 1 : (src.match(new RegExp(from, 'g')) ?? []).length;
    if (hits !== 1) { out.push(`BREAK NOT MADE | ${name} | ${hits} places`); continue; }
    fs.writeFileSync(file, typeof from === 'string' ? src.split(from).join(to) : src.replace(from, to));
    say(name, failed(spec ?? MAIL));
    fs.writeFileSync(file, src);
  }
  fs.writeFileSync('/tmp/breaks.txt', out.join('\n'));
  process.stdout.write(`\n${out.join('\n')}\n`);
});
