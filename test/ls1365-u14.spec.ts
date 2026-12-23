jest.mock('../src/checkout/dispute-won-alert.service', () => jest.requireActual('../src/checkout/ls-u14'));
// DISPUTE-WON-ALERT-BE: the email to the TGP owner when a dispute is won. The story through the real
// webhook door is in money-webhook-regrant.live.spec.ts. Here: the cases that need no database, where
// the service hangs, and the page "A dispute was won" as a person reads it.
import { readFileSync } from 'fs';
import { join } from 'path';
import { CheckoutModule } from '../src/checkout/checkout.module';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { ENV_RULES } from '../src/common/env-validation';

const read = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');

interface Alert {
  tick(): Promise<void>;
  tellOwner(chargeId: string): Promise<void>;
  tellOwnerOfMissed(now: Date): Promise<void>;
}
const provided: Array<{ name?: string }> = Reflect.getMetadata('providers', CheckoutModule);
const AlertService = provided.find((p) => p.name === 'DisputeWonAlertService');

const NOW = Date.now();
const transfer = (more: Record<string, unknown> = {}) => ({
  ...{ destination_user_id: 'coach-1', kind: 'coach_net', status: 'succeeded' },
  ...{ amount_cents: 9_480, netted_recovery_cents: 0, reversed_amount_cents: 0, ...more },
});
/** $100.00, less Stripe's fee and TGP's 2%; a team sale gives the head coach $5.00 of it. */
const settlement = (more: Record<string, unknown> = {}) => ({
  ...{ coach_user_id: 'coach-1', head_coach_user_id: null, status: 'settled', currency: 'usd' },
  ...{ gross_cents: 10_000, stripe_fee_cents: 320, platform_fee_cents: 200, refunded_cents: 0 },
  ...{ head_coach_split_cents: 0, coach_net_cents: 9_480, dispute_withdrawn_cents: 0 },
  ...{ dispute_fee_cents: 0, created_at: new Date('2026-12-03T23:30:00Z') },
  ...{ reconcile_requested_at: null, transfers: [transfer()], recoveries: [], notices: [] },
  ...more,
});

function world(sale: object | null, more: { log?: object[]; lostBefore?: boolean } = {}) {
  const dispute = {
    ...{ id: 'row-1', stripe_charge_id: 'ch_1', amount_cents: 10_000, currency: 'usd' },
    ledger_reversed: more.lostBefore ?? false,
    purchase: {
      created_at: new Date('2026-10-03T23:30:00Z'),
      coach: { id: 'coach-1', name: 'Sam Rivers', email: 'sam@example.com' },
    },
  };
  const disputes = jest.fn(async (_q: { where: Record<string, unknown> }) => [dispute]);
  const send = jest.fn(async (_m: Record<string, unknown>) => ({ status: 'sent' }));
  const alert: Alert = Reflect.construct(AlertService as new () => Alert, [
    {
      chargeDispute: { findMany: disputes },
      emailSendLog: { findMany: async () => more.log ?? [] },
      chargeSettlement: { findUnique: async () => sale },
    },
    { send },
  ]);
  return { alert, send, disputes, said: () => JSON.stringify(send.mock.calls) };
}

describe('U14 one dispute that throws stops the others', () => {
  const saved = process.env.OWNER_ALERT_EMAIL;
  beforeEach(() => void (process.env.OWNER_ALERT_EMAIL = 'owner.alerts@example.com'));
  afterEach(() => {
    if (saved === undefined) delete process.env.OWNER_ALERT_EMAIL;
    else process.env.OWNER_ALERT_EMAIL = saved;
  });
  const head = { destination_user_id: 'coach-2', kind: 'head_coach_split', amount_cents: 500 };
  const team = { head_coach_user_id: 'coach-2', head_coach_split_cents: 500 };
  const taken = { reversed_amount_cents: 9_480 };
  const again = { kind: 'coach_reinstate' };

  it.each<[string, object | null, boolean, RegExp]>([
    ['an older sale with no settlement', null, false, /Nothing was taken from the coach's share/],
    [
      "only Stripe's dispute fee was taken, because the win was heard first",
      settlement({
        dispute_fee_cents: 1_500,
        transfers: [transfer({ reversed_amount_cents: 1_500 })],
      }),
      ...([false, /Only Stripe's dispute fee of \$15\.00 USD was taken/] as const),
    ],
    [
      'an older sale that was paid at the charge',
      settlement({ status: 'legacy_destination', coach_net_cents: null, transfers: [] }),
      ...([false, /Nothing was taken from the coach's share/] as const),
    ],
    [
      'an older sale that was lost first and won later',
      settlement({ status: 'legacy_destination', coach_net_cents: null, transfers: [] }),
      ...([true, /cannot tell[^"]*".*ask engineering how much is owed\. Pay nothing/] as const),
    ],
    [
      'the money is not back at Stripe and the sale has no split yet',
      settlement({ status: 'awaiting_fee', coach_net_cents: null, dispute_withdrawn_cents: 1 }),
      ...([false, /cannot tell/] as const),
    ],
    [
      'the transfer back is still on its way',
      settlement({
        transfers: [transfer(taken), transfer({ ...again, status: 'pending' })],
        notices: [{ id: 'n' }],
      }),
      ...([false, /The coach's share goes back to the coach/] as const),
    ],
    [
      'the transfer back failed for good',
      settlement({
        transfers: [transfer(taken), transfer({ ...again, status: 'failed' })],
        notices: [{ id: 'n' }],
      }),
      ...([false, /Still owed: \$94\.80 USD to the coach\./] as const),
    ],
    [
      'a team sale: the coach has the share, the head coach does not',
      settlement({
        ...{ ...team, coach_net_cents: 8_980, notices: [{ id: 'n' }] },
        transfers: [
          transfer({ amount_cents: 8_980 }),
          transfer({ ...head, reversed_amount_cents: 500 }),
        ],
      }),
      ...([false, /Still owed: \$5\.00 USD to the head coach\./] as const),
    ],
    [
      'a sale in another currency',
      settlement({
        currency: 'eur',
        dispute_withdrawn_cents: 10_000,
        transfers: [transfer(taken)],
      }),
      ...([false, /Still owed: 94\.80 EUR to the coach\./] as const),
    ],
  ])('%s', async (_case, sale, lostBefore, text) => {
    const w = world(sale, { lostBefore });
    await w.alert.tellOwner('ch_1');
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(w.said().replace(/\\"/g, "'")).toMatch(text);
    expect(w.said()).toContain('Sam Rivers');
  });

  it('while the server still works on the money of that sale, it waits for the daily check', async () => {
    const w = world(settlement({ reconcile_requested_at: new Date() }));
    await w.alert.tellOwner('ch_1');
    expect(w.send).not.toHaveBeenCalled();
    // The daily check does not wait: it says that the server cannot tell yet.
    await w.alert.tellOwnerOfMissed(new Date());
    expect(w.said()).toMatch(/cannot tell/);
  });

  it('the email has a time limit, so a slow mail provider never holds up the answer to Stripe', async () => {
    const w = world(settlement());
    await w.alert.tellOwner('ch_1');
    expect(w.send.mock.calls[0][0]).toMatchObject({
      ...{ to: 'owner.alerts@example.com', template: 'dispute-won' },
      ...{ idempotencyKey: 'dispute-won:row-1', providerIdempotencyKey: 'dispute-won:row-1' },
      signal: expect.any(AbortSignal),
    });
  });

  const minutesAgo = (n: number) => new Date(NOW - n * 60_000);
  it.each([
    ['sent', 40, null],
    ['logged', 40, null],
    ['sending', 1, null],
    ['sending', 40, 'dispute-won:row-1:e2'],
    ['failed', 1, 'dispute-won:row-1:e2'],
  ])('an email that is %s since %s minutes: the next key is %s', async (status, ago, key) => {
    const w = world(settlement(), { log: [{ status, created_at: minutesAgo(ago) }] });
    await w.alert.tellOwner('ch_1');
    expect(w.send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual(key ? [key] : []);
  });

  it('a database that does not answer throws nothing, and the daily check looks 30 days back', async () => {
    const w = world(settlement());
    await w.alert.tellOwnerOfMissed(new Date('2026-12-31T11:00:00Z'));
    expect(w.disputes.mock.calls[0][0].where).toEqual({
      ...{ status: 'won', updated_at: { gte: new Date('2026-12-01T11:00:00Z') } },
    });
    w.disputes.mockRejectedValue(new Error('down'));
    await expect(w.alert.tellOwner('ch_1')).resolves.toBeUndefined();
    await expect(w.alert.tellOwnerOfMissed(new Date())).resolves.toBeUndefined();
  });

  it('the handler gets the service from the module, and each day at 11:00 UTC it looks again', async () => {
    const deps = Reflect.getMetadata('design:paramtypes', RefundDisputeHandlerService);
    expect(AlertService).toBeDefined();
    expect(deps[11]).toBe(AlertService);
    const w = world(settlement());
    const when = Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', w.alert.tick);
    expect(when).toMatchObject({ cronTime: '0 11 * * *', timeZone: 'UTC' });
    await w.alert.tick(); // never by itself inside a test run
    expect(w.send).not.toHaveBeenCalled();
    process.env.NODE_ENV = 'production';
    await w.alert.tick().finally(() => (process.env.NODE_ENV = 'test'));
    expect(w.send).toHaveBeenCalledTimes(1);
  });

  it('both lists of settings say that this address gets the email about a won dispute too', () => {
    expect(ENV_RULES.find((r) => r.name === 'OWNER_ALERT_EMAIL')?.default).toMatch(
      /dispute is won/,
    );
    expect(read('prod-switches.yml').split('- name: OWNER_ALERT_EMAIL')[1]).toMatch(
      /^[^#]*?dispute is won/,
    );
  });
});

describe('the page "A dispute was won", read by an owner who reads no code', () => {
  const pages = read('docs/runbooks/money-alerts.md');
  const part = () => flat(pages.split('\n## A dispute was won\n')[1] ?? '');

  it('is the last part of the page, and the email links to its heading', () => {
    expect(pages.split('\n## ').pop()).toMatch(/^A dispute was won\n/);
    expect(read('src/checkout/dispute-won-alert.service.ts')).toContain('#a-dispute-was-won');
  });

  it.each([
    ['nothing taken: do nothing', /\*\*Nothing was taken:\*\* do nothing\./],
    ['it goes back: do nothing', /\*\*The share goes back:\*\* do nothing\./],
    ['still owed: a person pays', /\*\*Still owed:\*\* a person has to pay\. Do all the steps/],
    [
      'not sure: look, then ask',
      /\*\*The server cannot tell:\*\* do steps 1 and 2\.[^*]*engineering/,
    ],
    [
      'step 1 names the page',
      /1\. .*\[Connected accounts\]\(https:\/\/dashboard\.stripe\.com\/connect/,
    ],
    ['step 1 finds a coach without a name', /1\. .*search for the coach's name, or the coach id/],
    [
      'step 2 stops a second payment',
      /2\. .*"TGP coach payout reinstated after dispute"\. \*\*It is there:\*\* the coach is paid\. Stop\./,
    ],
    [
      'step 3: TGP pays only money that came back',
      /3\. .*\[Disputes\]\(https:\/\/dashboard\.stripe\.com\/disputes\)[^#]*Not back yet\? Stop, and start again at step 1 the next day\. Not sure\? Ask Stripe's support before you pay\./,
    ],
    [
      'step 4 names the page and the buttons',
      /4\. .*\[Balances\]\(https:\/\/dashboard\.stripe\.com\/balance[^)]*\).*\*\*Transfers\*\* tab.*\*\*New\*\*.*once/,
    ],
    ['step 5: the books, the same day', /5\. .*same day.*engineering[^#]*a second time/],
    ['no email came', /\*\*No email, but Stripe says won\?\*\*[^#]*`OWNER_ALERT_EMAIL`/],
  ])('%s', (_case, words) => {
    expect(part()).toMatch(words);
  });

  it('the words it quotes are the words the server writes on the transfer', () => {
    expect(read('src/connect/fees/transfer-orchestrator.service.ts')).toContain(
      'TGP coach payout reinstated after dispute',
    );
  });
});

describe('a reversal that Stripe refused is not sent again, and the pages say so', () => {
  it.each([
    [
      'refund-transfer-reversal-review.md',
      /refused once \(`code=stripe_refused`[^)]*\) is not sent/,
    ],
    ['money-alerts.md', /keeps trying, unless Stripe refused it once/],
  ])('%s', (page, words) => {
    const text = flat(read(`docs/runbooks/${page}`));
    expect(text).toMatch(words);
    expect(text).not.toMatch(/the sweep keeps retrying|by hand: the server keeps trying/);
  });
});
