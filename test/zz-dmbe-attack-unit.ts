// DISPUTE-WON-ALERT-BE: the email to the TGP owner when a dispute is won. The story through the real
// webhook door is in money-webhook-regrant.live.spec.ts. Here: the cases that need no database, where
// the service hangs, and the page "A dispute was won" as a person reads it.
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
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

const WIN = new Date('2026-12-01T15:00:00Z');
/** The daily check of that day in December. */
const checkOn = (day: number) => new Date(Date.UTC(2026, 11, day, 11));

function world(
  sale: object | null,
  more: { log?: object[]; lostBefore?: boolean; closed?: Date | null; written?: Date } = {},
) {
  const dispute = {
    ...{ id: 'row-1', stripe_charge_id: 'ch_1', amount_cents: 10_000, currency: 'usd' },
    ...{ purchase_id: 'sale-1', updated_at: more.written ?? WIN },
    closed_at: more.closed === undefined ? WIN : more.closed,
    ledger_reversed: more.lostBefore ?? false,
    purchase: {
      created_at: new Date('2026-10-03T23:30:00Z'),
      coach: { id: 'coach-1', name: 'Sam Rivers', email: 'sam@example.com' },
    },
  };
  const disputes = jest.fn(async (_q: { where: Record<string, unknown> }) => [dispute]);
  const log = [...(more.log ?? [])];
  const send = jest.fn(async (_m: Record<string, unknown>) => {
    log.push({ status: 'sent', created_at: new Date() });
    return { status: 'sent' };
  });
  const sales = jest.fn(async () => sale);
  const alert: Alert = Reflect.construct(AlertService as new () => Alert, [
    {
      chargeDispute: { findMany: disputes },
      emailSendLog: { findMany: async () => log },
      chargeSettlement: { findUnique: sales },
    },
    { send },
  ]);
  return { alert, send, sales, dispute, disputes, said: () => JSON.stringify(send.mock.calls) };
}

describe('the email to the owner, case by case', () => {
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
      'a part was refunded before, and the win came before the money',
      settlement({
        ...{ refunded_cents: 3_000, dispute_withdrawn_cents: 7_000, dispute_fee_cents: 1_500 },
        transfers: [transfer(taken)],
        recoveries: [{ payee_user_id: 'coach-1', status: 'open', amount_cents: 2_020 }],
      }),
      ...([false, /Still owed: \$70\.00 USD to the coach\./] as const),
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
    // "Still owed" asks a person to pay, so only the daily check says it, never a notice from Stripe.
    const owed = text.source.startsWith('Still owed');
    expect(w.send).toHaveBeenCalledTimes(owed ? 0 : 1);
    if (owed) await w.alert.tellOwnerOfMissed(checkOn(2));
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(w.said().replace(/\\"/g, "'")).toMatch(text);
    expect(w.said()).toContain('"coach":"Sam Rivers. The coach id is coach-1."');
  });

  // Stripe refused the transfer back at the win (TGP's balance is too low, or the coach's account is
  // restricted): it stays pending while the server tries again for about 29 hours.
  const refused = () => {
    const back = transfer({ ...again, amount_cents: 7_980, status: 'pending' });
    const sale = settlement({
      ...{ dispute_fee_cents: 1_500, notices: [{ id: 'n' }], transfers: [transfer(taken), back] },
    });
    return { back, sale };
  };
  it.each([
    ['failed', /Still owed: \$79\.80 USD to the coach/],
    ['succeeded', /The coach's share goes back to the coach/],
  ])(
    'the transfer back is pending at the win and has %s a day later: the next daily check says so',
    async (end, text) => {
      const { back, sale } = refused();
      const w = world(sale);
      await w.alert.tellOwner('ch_1');
      await w.alert.tellOwnerOfMissed(checkOn(2));
      expect(w.send).not.toHaveBeenCalled(); // never "Nothing" before the answer is known
      Object.assign(back, { status: end });
      await w.alert.tellOwnerOfMissed(checkOn(3));
      await w.alert.tellOwnerOfMissed(checkOn(4));
      expect(w.send).toHaveBeenCalledTimes(1);
      expect(w.said()).toMatch(text);
    },
  );

  it.each<[string, { closed?: Date | null; lostBefore?: boolean; written?: Date }]>([
    ['the closing said won, and a later notice wrote the row again', { written: checkOn(4) }],
    ['an update said won, and no closing came', { closed: null }],
    ['it was lost first, so it closed long before', { closed: checkOn(-20), lostBefore: true }],
  ])(
    'a transfer that stays pending is told three days after the win, and not before: %s',
    async (_case, when) => {
      const w = world(refused().sale, when);
      await w.alert.tellOwner('ch_1');
      for (const day of [2, 3, 4]) await w.alert.tellOwnerOfMissed(checkOn(day));
      expect(w.send).not.toHaveBeenCalled(); // the last day before: 2 days and 20 hours
      await w.alert.tellOwnerOfMissed(checkOn(5)); // the first day after
      expect(w.said()).toMatch(/cannot tell.*ask engineering how much is owed\. Pay nothing/);
    },
  );

  // Step 1 has two texts. "Still owed": the server has counted every transfer that went before the
  // email. "Cannot tell": the transfer that waits is older than the email, and its amount is named.
  const waits = (more: Record<string, unknown> = {}) =>
    transfer({ ...again, amount_cents: 7_980, status: 'pending', ...more });
  const headBack = { ...head, kind: 'head_coach_reinstate' };
  const both = { ...team, coach_net_cents: 8_980 };
  it.each<[string, object | null, string, string]>([
    [
      'still owed',
      settlement({ transfers: [transfer(taken)] }),
      ...(['this email', '$94.80 USD'] as const),
    ],
    [
      'still owed to the coach and to the head coach: the sum',
      settlement({
        ...both,
        transfers: [
          transfer({ amount_cents: 8_980, reversed_amount_cents: 8_980 }),
          transfer({ ...head, reversed_amount_cents: 500 }),
        ],
      }),
      ...(['this email', '$94.80 USD'] as const),
    ],
    [
      'cannot tell, a transfer back waits',
      settlement({ transfers: [transfer(taken), waits()] }),
      ...(['the dispute closed', '$79.80 USD'] as const),
    ],
    [
      'cannot tell, the transfer that waits is larger than the disputed amount',
      settlement({ transfers: [transfer(taken), waits({ amount_cents: 11_500 })] }),
      ...(['the dispute closed', '$115.00 USD'] as const),
    ],
    [
      'cannot tell, two transfers back wait: the larger one, whichever comes first',
      settlement({
        ...both,
        transfers: [waits(headBack), waits({ amount_cents: 8_980 }), waits({ amount_cents: 600 })],
      }),
      ...(['the dispute closed', '$89.80 USD'] as const),
    ],
    [
      "cannot tell, only the head coach's transfer back waits",
      settlement({ ...both, transfers: [transfer({ amount_cents: 8_980 }), waits(headBack)] }),
      ...(['the dispute closed', '$5.00 USD'] as const),
    ],
    [
      'cannot tell, a transfer back waits on a sale in euros',
      settlement({ currency: 'eur', transfers: [transfer(taken), waits()] }),
      ...(['the dispute closed', '79.80 EUR'] as const),
    ],
    [
      'cannot tell, the settlement sweep still works on the sale: the disputed amount',
      settlement({ reconcile_requested_at: new Date() }),
      ...(['the dispute closed', '$100.00 USD'] as const),
    ],
    [
      'cannot tell, only the first payout waits: the disputed amount',
      settlement({ transfers: [transfer({ status: 'pending' })] }),
      ...(['the dispute closed', '$100.00 USD'] as const),
    ],
    [
      'cannot tell, one transfer back failed and none waits: the disputed amount',
      settlement({
        reconcile_requested_at: new Date(),
        transfers: [transfer(taken), waits({ status: 'failed', amount_cents: 11_500 })],
      }),
      ...(['the dispute closed', '$100.00 USD'] as const),
    ],
  ])('%s: step 1 names the payment, by our purchase id and the amount', async (...row) => {
    const [, sale, after, most] = row;
    const w = world(sale);
    await w.alert.tellOwnerOfMissed(checkOn(5));
    const [step] = (w.send.mock.calls[0][0].data as { steps: string[] }).steps;
    expect(step).toBe(
      `1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after ${after} with the text "TGP coach payout reinstated after dispute (purchase sale-1)" and an amount of ` +
        `${most} or less. Another id is another sale, and one transfer counts for one dispute only. It is there: you are done.`,
    );
  });

  const hoursAfter = (hours: number) => new Date(+WIN + hours * 3_600_000);
  it.each<[string, { closed?: Date | null; lostBefore?: boolean; written?: Date }]>([
    ['the closing said won', { written: hoursAfter(9) }],
    ['an update said won, and no closing came', { closed: null }],
    ['it was lost first, so it closed long before', { closed: checkOn(-20), lostBefore: true }],
  ])(
    'the win is younger than half a day at the daily check: "Still owed" waits for the check of the next day: %s',
    async (_case, when) => {
      const sale = settlement({ transfers: [transfer(taken)] });
      const w = world(sale, when);
      await w.alert.tellOwnerOfMissed(hoursAfter(12 - 1 / 60));
      expect(w.send).not.toHaveBeenCalled(); // Stripe can still send the notice that pays the coach
      await w.alert.tellOwnerOfMissed(hoursAfter(36 - 1 / 60));
      expect(w.said()).toMatch(/Still owed: \$94\.80 USD to the coach\./);
      const old = world(sale, when);
      await old.alert.tellOwnerOfMissed(hoursAfter(12));
      expect(old.said()).toMatch(/Still owed: \$94\.80 USD to the coach\./);
    },
  );

  it.each<[string, object, RegExp]>([
    ['nothing was taken', settlement(), /Nothing was taken/],
    ['the share goes back', settlement({ notices: [{ id: 'n' }] }), /The coach's share goes back/],
    ['cannot tell', settlement({ reconcile_requested_at: new Date() }), /cannot tell/],
  ])('%s: the daily check says so a minute after the win too', async (_case, sale, text) => {
    const w = world(sale);
    await w.alert.tellOwnerOfMissed(hoursAfter(1 / 60));
    expect(w.said()).toMatch(text);
  });

  it.each([
    ['the first payout of the sale', settlement({ transfers: [transfer({ status: 'pending' })] })],
    [
      "the head coach's transfer back",
      settlement({ ...both, transfers: [transfer({ amount_cents: 8_980 }), waits(headBack)] }),
    ],
  ])('%s still waits: nothing before three days, then "cannot tell"', async (_case, sale) => {
    const w = world(sale);
    await w.alert.tellOwner('ch_1');
    for (const day of [2, 3, 4]) await w.alert.tellOwnerOfMissed(checkOn(day));
    expect(w.send).not.toHaveBeenCalled();
    await w.alert.tellOwnerOfMissed(checkOn(5));
    expect(w.said()).toMatch(/cannot tell/);
  });

  it.each([
    ['23:01', 1, 0], ['23:00', 0, 1], ['22:59', -1, 1],
  ] as const)('ATTACK a win at %s UTC, the check of 11:00 the next day', async (_t, minute, told) => {
    const win = new Date(Date.UTC(2026, 11, 1, 23, minute));
    for (const when of [{ closed: win, written: win }, { closed: null, written: win }, { closed: checkOn(-20), lostBefore: true, written: win }]) {
      for (const currency of ['usd', 'eur']) {
        const w = world(settlement({ currency, transfers: [transfer(taken)] }), when);
        await w.alert.tellOwnerOfMissed(checkOn(2));
        expect(w.send).toHaveBeenCalledTimes(told);
        await w.alert.tellOwnerOfMissed(checkOn(3));
        expect(w.send).toHaveBeenCalledTimes(1);
        expect(w.said()).toMatch(currency === 'usd' ? /94[.]80 USD/ : /94[.]80 EUR/);
      }
    }
  });
  it('one dispute that fails does not stop the next one', async () => {
    const w = world(settlement());
    const first = { ...w.dispute, id: 'row-0', stripe_charge_id: 'ch_0' };
    w.disputes.mockResolvedValue([first, w.dispute]);
    w.sales.mockRejectedValueOnce(new Error('down'));
    await w.alert.tellOwnerOfMissed(checkOn(2));
    expect(w.send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual(['dispute-won:row-1']);
  });

  it('an address that is not one address gets no email, and the log says so', async () => {
    process.env.OWNER_ALERT_EMAIL = 'owner@example.test, second@example.test';
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const w = world(settlement());
      await w.alert.tellOwner('ch_1');
      expect(w.send).not.toHaveBeenCalled();
      expect(warned.mock.calls.flat().join(' ')).toMatch(/DISPUTE_WON_NO_EMAIL reason=invalid/);
      expect(warned.mock.calls.flat().join(' ')).not.toContain('example.test');
    } finally {
      warned.mockRestore();
    }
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
      'the email can come days after the win',
      /at the win, or with a daily check at 11:00 UTC when the answer needs longer, four days later at most/,
    ],
    [
      'step 1 names the page',
      /1\. .*\[Connected accounts\]\(https:\/\/dashboard\.stripe\.com\/connect/,
    ],
    [
      'step 1 finds a coach whose name at Stripe is another one',
      /1\. .*search for the coach's name\. Nothing, [^?]*\? [^.]*: search for the coach id from the email\./,
    ],
    [
      'step 2 names the payment',
      /2\. .*"TGP coach payout reinstated after dispute", the purchase id from the email behind it, and the amount from the email's step 1 or less\. Another id is another sale\. One transfer counts for one dispute only/,
    ],
    [
      'step 2, still owed: only a transfer from after the email counts',
      /2\. Look for a transfer from after the dispute closed\. The email says "Still owed"\? Then only one from after the email counts: the server has already counted the earlier ones\. It has the text "TGP coach payout/,
    ],
    ['step 2 without an id', /2\. .*No id in the email, or no email\? Go by the day/],
    ['step 2 stops a second payment', /2\. .*\*\*It is there:\*\* the coach is paid\. Stop\./],
    [
      'step 3: TGP pays only money that came back',
      /3\. .*\[Disputes\]\(https:\/\/dashboard\.stripe\.com\/disputes\)[^#]*Not back yet\? Stop, and start again at step 1 the next day\. Not sure\? Ask Stripe's support before you pay\./,
    ],
    [
      'step 4 names the page and the buttons',
      /4\. .*\[Balances\]\(https:\/\/dashboard\.stripe\.com\/balance[^)]*\).*\*\*Transfers\*\* tab.*\*\*New\*\*.*once/,
    ],
    [
      'step 4, TGP has too little money at Stripe',
      /\*\*TGP's balance is too low:\*\* [^*]*\*\*Add to balance\*\*[^#]*start again at step 1/,
    ],
    [
      'step 4, money that was added can leave again',
      /\*\*TGP's balance is too low:\*\* [^#]*It can take some days to arrive\. With automatic payouts on, it can leave again with the next payout, so look each day\. Once it is there, start again at step 1\./,
    ],
    [
      'step 4, the account cannot take transfers',
      /\*\*The account cannot take transfers:\*\* ask the coach to finish \*\*Get paid\*\*[^#]*start again at step 1/,
    ],
    [
      'step 4, any other refusal, or a coach who is gone',
      /\*\*Another reason, or the email says "Deleted user":\*\* [^*]*engineering/,
    ],
    [
      'no account under the name or the id',
      /\*\*Neither the name nor the coach id finds an account\?\*\*[^#]*\*\*Get paid\*\*[^#]*step 1[^#]*engineering/,
    ],
    [
      'the same email twice: one payment',
      /\*\*The same email twice\?\*\* Pay once\. The mail service can bring one email again a day later\. Not sure if you paid\? Look on the coach's account for your own payment first\./,
    ],
    [
      'the head coach: the same steps, and the text of that transfer',
      /Do the steps for the head coach's account too\. There the text of the transfer is "TGP head-coach split reinstated after dispute"\./,
    ],
    ['step 5: the books, the same day', /5\. .*same day.*engineering[^#]*a second time/],
    [
      'no email came',
      /\*\*No email, but Stripe says won\?\*\* Wait, four days at most: [^#]*11:00 UTC[^#]*engineering[^#]*`OWNER_ALERT_EMAIL`/,
    ],
  ])('%s', (_case, words) => {
    expect(part()).toMatch(words);
  });

  it('the words it quotes are the words the server writes on the transfer', () => {
    expect(read('src/connect/fees/transfer-orchestrator.service.ts')).toContain(
      'TGP coach payout reinstated after dispute (purchase ${row.purchase_id})',
    );
    expect(read('src/connect/fees/transfer-orchestrator.service.ts')).toContain(
      'TGP head-coach split reinstated after dispute (purchase ${row.purchase_id})',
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
