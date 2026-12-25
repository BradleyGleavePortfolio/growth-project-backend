import { NotFoundException } from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';
import { ThankYouService } from '../src/storefront/thank-you.service';
import { renderThankYouPage } from '../src/storefront/thank-you.html';

// PR-15A A3 — SSR thank-you page.
//
// Verifies the brief invariants:
//   - drops (delivered + upcoming) surface on the page
//   - receipt summary renders amount + package
//   - recurring purchase renders next-charge
//   - unknown session id → 404
//   - not-yet-entitled purchase → 404 (no misleading empty page)
//   - empty drop list still renders a calm "your coach is finalising"
//     message — no broken state
//   - reuses listDropsForBuyer buyer-scoped to the just-converted purchase
//   - all buyer/coach strings escape HTML

const PURCHASE = {
  id: 'pur_1',
  stripe_checkout_session_id: 'cs_test_abc',
  client_user_id: 'buyer_1',
  package_id: 'pkg_1',
  amount_cents: 9900,
  currency: 'usd',
  billing_type: 'one_time',
  entitlement_active: true,
  current_period_end: null,
  package: { name: 'Pro Strength 12-Week' },
  scheduled_drops: [],
};

function makePrisma(state: { purchases: any[] }) {
  return {
    clientPurchase: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          state.purchases.find(
            (p) => p.stripe_checkout_session_id === where.stripe_checkout_session_id,
          ) ?? null,
      ),
    },
  };
}

describe('ThankYouService (PR-15A A3)', () => {
  it('renders unlocked + upcoming drops and a receipt summary', async () => {
    const prisma = makePrisma({ purchases: [PURCHASE] });
    const checkout = {
      listDropsForBuyer: jest.fn(async (_buyerId: string, _purchaseId: string) => ({
        drops: [
          {
            id: 'd_fired',
            asset_type: 'workout_program',
            asset_id: 'a1',
            asset_revision_id: null,
            cadence_kind: 'immediate',
            display_title: 'Week 1: Foundation',
            display_caption: null,
            fire_at: new Date('2026-01-10T00:00:00Z'),
            fired_at: new Date('2026-01-10T00:00:00Z'),
            status: 'fired',
            materialised_ref: 'assignment-1',
          },
          {
            id: 'd_pending',
            asset_type: 'meal_plan',
            asset_id: 'a2',
            asset_revision_id: null,
            cadence_kind: 'relative_to_purchase',
            display_title: 'Day 7 reset meal',
            display_caption: null,
            fire_at: new Date('2026-01-22T00:00:00Z'),
            fired_at: null,
            status: 'pending',
            materialised_ref: null,
          },
        ],
      })),
    };
    const svc = new ThankYouService(prisma as never, checkout as never);
    const vm = await svc.buildViewModel('cs_test_abc');
    expect(vm.packageName).toBe('Pro Strength 12-Week');
    expect(vm.amountFormatted).toBe('$99.00');
    expect(vm.isRecurring).toBe(false);
    expect(vm.unlocked.map((d) => d.id)).toEqual(['d_fired']);
    expect(vm.upcoming.map((d) => d.id)).toEqual(['d_pending']);

    const html = renderThankYouPage(vm);
    expect(html).toMatch(/Pro Strength 12-Week/);
    expect(html).toMatch(/\$99\.00/);
    expect(html).toMatch(/Week 1: Foundation/);
    expect(html).toMatch(/Day 7 reset meal/);
    expect(html).toMatch(/Unlocked now/);
    expect(html).toMatch(/Coming up/);

    // The service called listDropsForBuyer buyer-scoped to the
    // just-converted purchase's owner — proves A3's reuse contract.
    expect(checkout.listDropsForBuyer).toHaveBeenCalledWith('buyer_1', 'pur_1');
  });

  it('recurring purchase renders next-charge', async () => {
    const recurring = {
      ...PURCHASE,
      billing_type: 'recurring',
      current_period_end: new Date('2026-02-15T00:00:00Z'),
    };
    const prisma = makePrisma({ purchases: [recurring] });
    const checkout = {
      listDropsForBuyer: jest.fn(async () => ({ drops: [] })),
    };
    const svc = new ThankYouService(prisma as never, checkout as never);
    const vm = await svc.buildViewModel('cs_test_abc');
    expect(vm.isRecurring).toBe(true);
    expect(vm.nextChargeAt).toEqual(new Date('2026-02-15T00:00:00Z'));
    const html = renderThankYouPage(vm);
    expect(html).toMatch(/Next charge/);
    expect(html).toMatch(/Feb 14|Feb 15/); // tz-dependent on the test runner
  });

  it('only-future drops still renders the upcoming schedule (no broken state)', async () => {
    const prisma = makePrisma({ purchases: [PURCHASE] });
    const checkout = {
      listDropsForBuyer: jest.fn(async () => ({
        drops: [
          {
            id: 'd_pending',
            asset_type: 'workout_program',
            asset_id: 'a1',
            asset_revision_id: null,
            cadence_kind: 'fixed_calendar',
            display_title: 'Week 2',
            display_caption: null,
            fire_at: new Date('2026-02-01T00:00:00Z'),
            fired_at: null,
            status: 'pending',
            materialised_ref: null,
          },
        ],
      })),
    };
    const svc = new ThankYouService(prisma as never, checkout as never);
    const vm = await svc.buildViewModel('cs_test_abc');
    expect(vm.unlocked).toEqual([]);
    expect(vm.upcoming.length).toBe(1);
    const html = renderThankYouPage(vm);
    expect(html).toMatch(/Coming up/);
    expect(html).not.toMatch(/Unlocked now/);
  });

  it('unknown session id returns 404', async () => {
    const prisma = makePrisma({ purchases: [] });
    const checkout = { listDropsForBuyer: jest.fn() };
    const svc = new ThankYouService(prisma as never, checkout as never);
    await expect(svc.buildViewModel('cs_does_not_exist')).rejects.toThrow(NotFoundException);
  });

  it('not-yet-entitled purchase returns 404', async () => {
    const prisma = makePrisma({
      purchases: [{ ...PURCHASE, entitlement_active: false }],
    });
    const checkout = { listDropsForBuyer: jest.fn() };
    const svc = new ThankYouService(prisma as never, checkout as never);
    await expect(svc.buildViewModel('cs_test_abc')).rejects.toThrow(NotFoundException);
  });

  it('escapes HTML in package + drop strings to prevent XSS', async () => {
    const prisma = makePrisma({
      purchases: [
        {
          ...PURCHASE,
          package: { name: '<script>alert(1)</script>' },
        },
      ],
    });
    const checkout = {
      listDropsForBuyer: jest.fn(async () => ({
        drops: [
          {
            id: 'd1',
            asset_type: 'pdf',
            asset_id: 'a1',
            asset_revision_id: null,
            cadence_kind: 'immediate',
            display_title: '"><img onerror=alert(1)>',
            display_caption: null,
            fire_at: new Date(),
            fired_at: new Date(),
            status: 'fired',
            materialised_ref: null,
          },
        ],
      })),
    };
    const svc = new ThankYouService(prisma as never, checkout as never);
    const vm = await svc.buildViewModel('cs_test_abc');
    const html = renderThankYouPage(vm);
    expect(html).not.toMatch(/<script>alert/);
    expect(html).toMatch(/&lt;script&gt;/);
    expect(html).toMatch(/&quot;&gt;&lt;img/);
  });

  it('empty drop list shows calm "finalising" message', async () => {
    const prisma = makePrisma({ purchases: [PURCHASE] });
    const checkout = {
      listDropsForBuyer: jest.fn(async () => ({ drops: [] })),
    };
    const svc = new ThankYouService(prisma as never, checkout as never);
    const vm = await svc.buildViewModel('cs_test_abc');
    const html = renderThankYouPage(vm);
    expect(html).toMatch(/finalising/);
  });

  // PUBLIC-WEB (op164): the receipt card uses the 16 px card radius.
  it('the receipt card uses 16 px corners', () => {
    const html = renderThankYouPage({
      packageName: 'P',
      amountFormatted: '$1.00',
      isRecurring: false,
      nextChargeAt: null,
      unlocked: [],
      upcoming: [],
    });
    expect(html).toMatch(/\.card \{[^}]*border-radius: 16px;/);
    expect(html).not.toContain('border-radius: 18px');
  });
});

// PACKAGE-WORDS-BE (22): the page after paying, over the real list of the purchase. A message reaches the client
// in the chat; the page has no row for it, waiting or sent.
describe('the page after paying has no messages', () => {
  const LABEL = 'After your first workout';
  const DAY = new Date('2026-01-22T12:00:00Z');
  type Row = Record<string, unknown> & { asset_type: string };
  type Asked = { where: { asset_type?: { not?: string }; status: { in: string[] } } };

  const page = async (
    statuses: string[],
    row: Row,
    others: Array<Row & { status: string }> = [],
  ) => {
    const drops = [
      ...statuses.map((status) => ({ id: status, status, created_at: DAY, ...row })),
      ...others.map((other) => ({ id: 'other', created_at: DAY, ...other })),
    ];
    const prisma = {
      clientPurchase: { findFirst: async () => ({ ...PURCHASE, scheduled_drops: drops }) },
      scheduledDrop: {
        findMany: async ({ where }: Asked) =>
          drops.filter(
            (d) => d.asset_type !== where.asset_type?.not && where.status.in.includes(d.status),
          ),
      },
    } as never;
    const none = {} as never;
    const checkout = new CheckoutService(prisma, none, none, none, none, none);
    return renderThankYouPage(
      await new ThankYouService(prisma, checkout).buildViewModel('cs_test_abc'),
    );
  };

  it.each(['pending', 'due', 'dispatching', 'fired', 'delivered'])(
    '22: a message that is %s is not on it',
    async (status) => {
      const words = { display_title: LABEL, display_caption: 'Hey {first_name}' };
      const html = await page([status], { asset_type: 'auto_message', ...words });
      expect(html).not.toContain('<p class="row-title">');
      expect(html).not.toMatch(/first_name|After your first workout/);
    },
  );

  // The block of a purchase that shows no piece yet, word for word as main has it.
  const BLOCK =
    '<section class="block calm"><p>Your coach is finalising your deliverables. ' +
    "You'll get a push as soon as the first item unlocks.</p></section>";
  const MESSAGE = { asset_type: 'auto_message', display_caption: 'Hey {first_name}' };

  it.each(['pending', 'due', 'dispatching', 'fired', 'delivered', 'failed', 'canceled'])(
    '22: a purchase of nothing but a message that is %s: the whole page, only without the block',
    async (status) => {
      const html = await page([status], MESSAGE);
      expect(html).not.toMatch(/finalising|unlocks/);
      expect(html).toBe((await page([], MESSAGE)).replace(BLOCK, ''));
      for (const kept of [
        '<h1>Thanks for joining Pro Strength 12-Week.</h1>',
        '<p class="receipt"><span>Paid</span><strong>$99.00</strong></p>',
        '<p class="alt">Open the Growth Project app to start your deliverables.</p>',
      ]) {
        expect(html).toContain(kept);
      }
    },
  );

  it('22 pin: a purchase with no piece at all keeps the block, word for word', async () => {
    expect(await page([], MESSAGE)).toContain(BLOCK);
  });

  it.each(['failed', 'canceled', 'skipped'])(
    '22 pin: a message beside a program that is %s keeps the block, word for word',
    async (status) => {
      const program = { asset_type: 'workout_program', status };
      expect(await page(['fired'], MESSAGE, [program])).toContain(BLOCK);
    },
  );

  it.each(['workout_program', 'workout_plan', 'meal_plan', 'pdf', 'video'])(
    'a waiting %s keeps its title and its caption',
    async (asset_type) => {
      const label = { asset_type, display_title: LABEL, display_caption: 'Week 1' };
      const html = await page(['pending'], { ...label, cadence_kind: 'on_completion' });
      expect(html).toContain(`<p class="row-title">${LABEL}</p>`);
      expect(html).toContain('<p class="row-caption">Week 1</p>');
    },
  );
});
