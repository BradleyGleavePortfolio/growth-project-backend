// The real token library and the real service: open the link of the email, a second time, and after 15 minutes.
import { ConfigService } from '@nestjs/config';
import { CheckoutRecoveryService } from '../src/storefront/checkout-recovery.service';
const RealDate = Date;
let shift = 0;
class Moved extends RealDate {
  constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(RealDate.now() + shift); }
  static now() { return RealDate.now() + shift; }
}
(global as any).Date = Moved;
async function main() {
  const row = (left: number) => ({ id: 'c1', guest_email: 'alex@example.com', guest_name: 'Alex Doe', status: 'pending', created_at: new Date(), expires_at: new Date(Date.now() + left),
    package_snapshot: { name: 'Strength Plan', price_cents: 4900, currency: 'usd', billing_type: 'one_time' }, package: { name: 'Strength Plan', recurring_amount_cents: null, recurring_interval: null, recurring_interval_count: null } });
  for (const [label, left, steps] of [
    ['open at once, then again', 86_400_000, [0, 1000]],
    ['open after 14 min 50 s', 86_400_000, [890_000]],
    ['open after 15 min 10 s', 86_400_000, [910_000]],
    ['checkout has 5 minutes left, open after 6', 300_000, [360_000]],
  ] as [string, number, number[]][]) {
    shift = 0;
    const r = row(left);
    let link = '';
    const prisma: any = { guestCheckout: { findFirst: async () => r, findUnique: async () => r }, emailSendLog: { count: async () => 0 } };
    const email: any = { send: async (m: any) => { link = m.data.resume_url; return { status: 'sent' }; } };
    const s = new CheckoutRecoveryService(prisma, new ConfigService({ CHECKOUT_RECOVERY_SECRET: 's'.repeat(48) }), email);
    await s.sendRecoveryLink('share-token-0123456789', 'alex@example.com');
    const jwt = decodeURIComponent(link.split('/checkout/resume/')[1]);
    for (const at of steps) {
      shift = at;
      const said = await s.verifyToken('share-token-0123456789', jwt).then((c) => `opens ${c.guest_checkout_id}`, (e) => `refused ${JSON.stringify(e.getResponse())}`);
      console.log(`LINK | ${label} | +${at / 1000}s | ${said}`);
    }
  }
  process.exit(0);
}
main().catch((e) => { console.log('LINK | broke', e); process.exit(1); });
