// LO-1365-1 own table: money rows against the text of the email.
import { CheckoutModule } from '../src/checkout/checkout.module';
import { EmailService } from '../src/email/email.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';

interface Alert {
  tellOwner(chargeId: string): Promise<void>;
  tellOwnerOfMissed(now: Date): Promise<void>;
}
const provided: Array<{ name?: string }> = Reflect.getMetadata('providers', CheckoutModule);
const AlertService = provided.find((p) => p.name === 'DisputeWonAlertService');
const mail: EmailService = Reflect.construct(EmailService, [{}, { get: () => undefined }]);
const T = (m: Record<string, unknown> = {}) => ({
  destination_user_id: 'c1', kind: 'coach_net', status: 'succeeded', amount_cents: 9_480,
  netted_recovery_cents: 0, reversed_amount_cents: 0, ...m,
});
const R = (m: Record<string, unknown> = {}) => ({ payee_user_id: 'c1', status: 'open', amount_cents: 2_020, collected_cents: 0, ...m });
const S = (m: Record<string, unknown> = {}) => ({
  coach_user_id: 'c1', head_coach_user_id: null, status: 'settled', currency: 'usd', gross_cents: 10_000,
  stripe_fee_cents: 320, platform_fee_cents: 200, refunded_cents: 0, head_coach_split_cents: 0, coach_net_cents: 9_480,
  dispute_withdrawn_cents: 0, dispute_fee_cents: 1_500, created_at: new Date('2026-12-03T23:30:00Z'),
  reconcile_requested_at: null, transfers: [T()], recoveries: [], notices: [], ...m,
});
const words = (h: string) => h.replace(/<style.*?<\/style>/gs, ' ').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#x3D;/g, '=').replace(/\s+/g, ' ').trim();
async function read(sale: object | null, d: Record<string, unknown> = {}, coach: Record<string, unknown> = {}) {
  const send = jest.fn(async (_m: Record<string, unknown>) => ({ status: 'sent' }));
  const row = {
    id: 'row-1', stripe_charge_id: 'ch_1', amount_cents: 10_000, currency: 'usd', ledger_reversed: false, ...d,
    purchase: { created_at: new Date('2026-10-03T00:00:00Z'), coach: { id: 'c1', name: 'Sam Rivers', email: 'sam@example.com', ...coach } },
  };
  const alert: Alert = Reflect.construct(AlertService as new () => Alert, [
    { chargeDispute: { findMany: async () => [row] }, emailSendLog: { findMany: async () => [] }, chargeSettlement: { findUnique: async () => sale } },
    { send },
  ]);
  await alert.tellOwner('ch_1');
  const arg = send.mock.calls[0]?.[0] as { template: 'dispute-won'; data: Record<string, unknown> } | undefined;
  if (!arg) return 'NO EMAIL';
  const { html, subject } = mail.render(arg.template, arg.data);
  return `${subject} || ${words(html)}`;
}
const won = [{ id: 'n' }];
const back = (cents: number, m = {}) => T({ kind: 'coach_reinstate', amount_cents: cents, ...m });
const taken = T({ reversed_amount_cents: 9_480 });
const team = { head_coach_user_id: 'h1', head_coach_split_cents: 500, coach_net_cents: 8_980 };
const H = (m = {}) => T({ destination_user_id: 'h1', kind: 'head_coach_split', amount_cents: 500, ...m });

describe('LO-1365 table', () => {
  beforeEach(() => void (process.env.OWNER_ALERT_EMAIL = 'owner@example.com'));
  it.each<[string, object | null, Record<string, unknown>, Record<string, unknown>, RegExp]>([
    ['T2 usual', S({ transfers: [taken, back(7_980)], notices: won }), {}, {}, /goes back to the coach/],
    ['T3 late', S({ dispute_withdrawn_cents: 10_000, transfers: [taken], recoveries: [R()] }), {}, {}, /Still owed: \$100\.00 USD to the coach\./],
    ['part refund, win back', S({ refunded_cents: 3_000, transfers: [taken, back(4_980)], notices: won }), { amount_cents: 7_000 }, {}, /goes back to the coach/],
    ['part refund, win late', S({ refunded_cents: 3_000, dispute_withdrawn_cents: 7_000, transfers: [taken], recoveries: [R()] }), { amount_cents: 7_000 }, {}, /Still owed: \$70\.00 USD to the coach\./],
    ['team, both late', S({ ...team, dispute_withdrawn_cents: 10_000, transfers: [T({ amount_cents: 8_980, reversed_amount_cents: 8_980 }), H({ reversed_amount_cents: 500 })], recoveries: [R()] }), {}, {}, /Still owed: \$95\.00 USD to the coach and \$5\.00 USD to the head coach\./],
    ['team, all back', S({ ...team, transfers: [T({ amount_cents: 8_980, reversed_amount_cents: 8_980 }), H({ reversed_amount_cents: 500 }), back(7_480), H({ kind: 'head_coach_reinstate' })], notices: won }), {}, {}, /goes back to the coach/],
    ['yen', S({ currency: 'jpy', dispute_fee_cents: 1_300, dispute_withdrawn_cents: 10_000, transfers: [taken], recoveries: [R({ amount_cents: 1_820 })] }), { currency: 'jpy' }, {}, /Amount: 10,000 JPY .*fee|Amount: 10,000 JPY .*Still owed: 10,000 JPY to the coach\./],
    ['deleted coach, late', S({ dispute_withdrawn_cents: 10_000, transfers: [taken], recoveries: [R()] }), {}, { name: 'Deleted user', email: 'x@deleted.invalid' }, /Coach: Deleted user Amount/],
    ['a payment below its fees', S({ gross_cents: 50, stripe_fee_cents: 31, platform_fee_cents: 1, coach_net_cents: 18, dispute_fee_cents: 0, transfers: [T({ amount_cents: 18, reversed_amount_cents: 18 }), back(18)], notices: won }), { amount_cents: 50 }, {}, /Amount: \$0\.50 USD/],
    ['zero amount in the row', S({ dispute_fee_cents: 0 }), { amount_cents: 0 }, {}, /Amount: \$0\.00 USD/],
    ['the coach holds more than the sale pays', S({ dispute_fee_cents: 1_500 }), {}, {}, /Only Stripe's dispute fee of \$15\.00/],
    ['markup in the name', S({ dispute_fee_cents: 0 }), {}, { name: "Pat O'Neil <b>x</b>" }, /Pat O'Neil/],
  ])('%s', async (label, sale, d, coach, text) => {
    const got = await read(sale, d, coach);
    console.log(`LO1365T ${label} :: ${got}`);
    expect(got).toMatch(text);
  });

  it('the coach notice that throws does not stop the owner email', async () => {
    const told: string[] = [];
    const h: RefundDisputeHandlerService = Object.assign(Object.create(RefundDisputeHandlerService.prototype), {
      logger: { warn: () => undefined },
      payoutNotices: { dispatchForCharge: async () => Promise.reject(new Error('x')) },
      wonAlert: { tellOwner: async (c: string) => void told.push(c) },
    });
    await h.deliverPayoutNotices('ch_1');
    expect(told).toEqual(['ch_1']);
  });
});
