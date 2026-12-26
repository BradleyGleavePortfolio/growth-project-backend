import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Throwaway: each change undone alone, in a copy of the tree. Never merged.
jest.setTimeout(900_000);
const root = join(__dirname, '..');
const copy = mkdtempSync(join(tmpdir(), 'breaks-'));
execFileSync('bash', ['-c', `tar -C "${root}" --exclude=./node_modules --exclude=./.git -cf - . | tar -C "${copy}" -xf -`]);
symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
const run = (specs: string[]) => {
  const out = join(copy, 'result.json');
  writeFileSync(out, '{}');
  const args = ['jest', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...specs];
  const done = spawnSync('npx', args, { cwd: copy, encoding: 'utf8', maxBuffer: 1 << 28 });
  const result = JSON.parse(readFileSync(out, 'utf8'));
  if (!result.testResults) throw new Error(done.stderr.slice(-2000));
  const all = result.testResults.flatMap((f: any) => f.assertionResults);
  const crashed = result.testResults.filter((f: any) => f.assertionResults.length === 0);
  if (crashed.length) throw new Error(`did not run: ${crashed[0].message.slice(0, 1500)}`);
  return { total: all.length, red: all.filter((t: any) => t.status === 'failed').map((t: any) => t.title as string) };
};
const undone = (file: string, from: string, to: string, specs: string[]) => {
  const path = join(copy, file);
  const text = readFileSync(path, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`not found once in ${file}: ${from}`);
  writeFileSync(path, text.replace(from, () => to));
  try {
    return run(specs);
  } finally {
    writeFileSync(path, text);
  }
};
const report = (name: string, r: { total: number; red: string[] }) =>
  process.stderr.write(`\nBREAK ${name}: ${r.red.length} red of ${r.total}\n${r.red.map((t) => `BREAK   - ${t}`).join('\n')}\n`);
const API = 'src/connect/stripe-connect-api.service.ts';
const WEB = 'src/storefront/guest-checkout.service.ts';
const PAGE = 'docs/runbooks/money-alerts.md';
const OWN = 'test/web-pay-cards-be.spec.ts';
const OLD = 'test/checkout-hosted-payment-settle.spec.ts';
const WON = 'test/dispute-won-alert.spec.ts';
const PLAN = 'test/guest-checkout.service.spec.ts';
const IF = "    if (status === 'canceled' || status === 'incomplete_expired') return;\n";
const READ = '    const { status } = await this.stripe.retrieveSubscription(subscriptionId);\n';
const SAME = " **The same email twice, with the same day of the\n  payment?** Pay once. Another day is another payment: pay that one too. Not sure if you paid? Look on the coach's account\n  for your own payment first.\n";

it('control', () => {
  const r = run([OWN, OLD, WON, PLAN]);
  report('control', r);
  expect(r.red).toEqual([]);
});
it.each<[string, string, string, string, string[], RegExp]>([
  ['the web page does not ask for cards only', WEB, '          cardsOnly: true,\n', '', [OWN, OLD], /paid once/],
  ['the word is not read', API, 'params.cardsOnly\n', 'false\n', [OWN, OLD], /paid once/],
  ['cards only for the app too', API, 'params.cardsOnly\n', 'true\n', [OWN, OLD], /the app's own payment sheet/],
  ['cards and every method together', API, "{ 'payment_method_types[0]': 'card' }\n        :", "{ 'payment_method_types[0]': 'card', 'automatic_payment_methods[enabled]': 'true' }\n        :", [OWN, OLD], /paid once/],
  ['no read, no stop', WEB, READ + IF, '', [OWN, PLAN], /canceled before the full-refund/],
  ['canceled is not known', WEB, "status === 'canceled' || ", '', [OWN, PLAN], /canceled before the dispute/],
  ['incomplete_expired is not known', WEB, " || status === 'incomplete_expired'", '', [OWN, PLAN], /incomplete_expired before/],
  ['always over', WEB, IF, '    if (status) return;\n', [OWN, PLAN], /the plan runs/],
  ['a read that fails is taken as over', WEB, 'retrieveSubscription(subscriptionId);\n    if', "retrieveSubscription(subscriptionId).catch(() => ({ status: 'canceled' }));\n    if", [OWN, PLAN], /does not answer the read/],
  ['a read that fails is taken as running', WEB, 'retrieveSubscription(subscriptionId);\n    if', "retrieveSubscription(subscriptionId).catch(() => ({ status: 'active' }));\n    if", [OWN, PLAN], /does not answer the read/],
  ['the waiting amount is left out while the sale is worked on', 'src/checkout/dispute-won-alert.service.ts', 'const waits = sale.transfers.filter(', 'const waits = (sale.reconcile_requested_at ? [] : sale.transfers).filter(', [WON], /still works on the sale: step 1/],
  ['a look is noted on a row that moved on', 'src/storefront/lost-webhook-reconcile.service.ts', "where: { id: checkoutId, status: 'pending' },\n      data: { last_error", 'where: { id: checkoutId },\n      data: { last_error', [OWN], /still pending/],
  ['page: no word at Still owed', PAGE, SAME, '\n', [WON], /the same email twice, at/],
  ['page: the old lines too', PAGE, '**No email, but Stripe says won?**', '**The same email twice?** Pay once.\n\n**No email, but Stripe says won?**', [WON], /in one place only/],
])('undone: %s', (name, file, from, to, specs, named) => {
  const r = undone(file, from, to, specs);
  report(name, r);
  expect(r.red.join('\n')).toMatch(named);
});
