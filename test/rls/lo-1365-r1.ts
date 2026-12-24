// LO-1365 round 1: Stripe refused the transfer back at the win (TGP's balance was too low, or the
// coach's account is restricted). The row stays `pending` while the server tries again for about 29
// hours, and then it is `failed` for good. The one email for the dispute goes out at the win.
import { CheckoutModule } from '../../src/checkout/checkout.module';

interface Alert {
  tellOwner(chargeId: string): Promise<void>;
  tellOwnerOfMissed(now: Date): Promise<void>;
}
const provided: Array<{ name?: string }> = Reflect.getMetadata('providers', CheckoutModule);
const AlertService = provided.find((p) => p.name === 'DisputeWonAlertService');

const transfer = (more: Record<string, unknown>) => ({
  ...{ destination_user_id: 'coach-1', kind: 'coach_net', status: 'succeeded', attempts: 1 },
  ...{ amount_cents: 9_480, netted_recovery_cents: 0, reversed_amount_cents: 0, last_error: null },
  ...{ stripe_transfer_id: 'tr_1', next_attempt_at: null, max_attempts: 6, ...more },
});
const REFUSED = {
  ...{ kind: 'coach_reinstate', stripe_transfer_id: null, amount_cents: 7_980 },
  last_error: 'SFEE_TRANSFER_PLATFORM_BALANCE_INSUFFICIENT',
};

describe('the transfer back was refused at the win', () => {
  const saved = process.env.OWNER_ALERT_EMAIL;
  afterEach(() => {
    if (saved === undefined) delete process.env.OWNER_ALERT_EMAIL;
    else process.env.OWNER_ALERT_EMAIL = saved;
  });

  it('the owner is never left with "Nothing" when the coach is not paid in the end', async () => {
    process.env.OWNER_ALERT_EMAIL = 'owner.alerts@example.com';
    const back = transfer({ ...REFUSED, status: 'pending', next_attempt_at: new Date() });
    const sale = {
      ...{ coach_user_id: 'coach-1', head_coach_user_id: null, status: 'settled', currency: 'usd' },
      ...{ gross_cents: 10_000, stripe_fee_cents: 320, platform_fee_cents: 200, refunded_cents: 0 },
      ...{ head_coach_split_cents: 0, coach_net_cents: 9_480, dispute_withdrawn_cents: 0 },
      ...{ dispute_fee_cents: 1_500, created_at: new Date('2026-12-03T23:30:00Z') },
      ...{ reconcile_requested_at: null, recoveries: [], notices: [{ id: 'n' }] },
      transfers: [transfer({ reversed_amount_cents: 9_480, status: 'reversed' }), back],
    };
    const dispute = {
      ...{ id: 'row-1', stripe_charge_id: 'ch_1', amount_cents: 10_000, currency: 'usd' },
      ledger_reversed: false,
      purchase: {
        created_at: new Date('2026-10-03T23:30:00Z'),
        coach: { id: 'coach-1', name: 'Sam Rivers', email: null },
      },
    };
    const log: Array<{ status: string; created_at: Date }> = [];
    const send = jest.fn(async (_m: Record<string, unknown>) => {
      log.push({ status: 'sent', created_at: new Date() });
      return { status: 'sent' };
    });
    const alert: Alert = Reflect.construct(AlertService as new () => Alert, [
      {
        chargeDispute: { findMany: async () => [dispute] },
        emailSendLog: { findMany: async () => log },
        chargeSettlement: { findUnique: async () => sale },
      },
      { send },
    ]);

    await alert.tellOwner('ch_1'); // right after the win
    Object.assign(back, { status: 'failed', attempts: 6, next_attempt_at: null }); // 29 hours later
    await alert.tellOwnerOfMissed(new Date()); // the next daily check

    expect(JSON.stringify(send.mock.calls)).toMatch(/Still owed: \$79\.80 USD to the coach/);
  });
});
