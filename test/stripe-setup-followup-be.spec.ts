/**
 * STRIPE-SETUP-FOLLOWUP-BE (item 23, #ALM-E130): the coach's "New purchase"
 * alert for a free grant opens the client, a second failed payout alerts again,
 * and the owner's Stripe set-up steps cannot lead the owner wrong.
 *
 * G1  A free invite grant (free and prepaid) and a free package claim send the
 *     coach's "New purchase" alert with the client page link
 *     tgp://coach/clients/<client user id>. Its body, kind, channels and
 *     payload stay as at main. The charge page reads Stripe sales only
 *     (getChargeBreakdown filters `source: null`), so the purchases link of a
 *     grant opened "That charge is not on your account" (m#1088 LO C1, LS
 *     follow-up 1).
 * G2  A Stripe sale (`source` null) still sends tgp://coach/purchases/<purchase id>.
 * G3  After payout A failed and alerted, a failed (or canceled) event for a
 *     different payout B of the same coach alerts again, once, for B (b#1307
 *     LO C2: no test pinned the `stripe_payout_id` part of the alert check).
 * D1-D5  The owner's Stripe steps (docs/stripe-setup.md, docs/connect-setup.md),
 *     beside the section 2.2 event-list pin in stripe-ready-be-webhooks.spec.ts:
 *     the Snapshot payload, the signing secret step, the section pointers,
 *     section 5.2 (local Stripe CLI, both forward flags) and section 3 (the
 *     owner-approved workflow path, the Fly app of fly.toml, no value typed on
 *     a command line).
 *
 * Real wiring: InviteGrantService (grantForAttachedCode, claimFreePackage)
 * and PurchaseFanoutService (onPurchaseEntitled, flushAlerts) for G1 and G2;
 * BillingService.handleEvent for G3. Only Prisma and NotificationsService are
 * in memory.
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { BillingService } from '../src/billing/billing.service';
import { FEATURE_CONTRACTS_ENABLED_ENV } from '../src/contracts/contracts.feature';
import {
  GRANT_SOURCE,
  InviteGrantService,
  type CodeBinding,
} from '../src/invite-grant/invite-grant.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { notificationTableFrom } from './support/notification-table';
import { incomingLinkPath, resolveAppLink } from './utils/phone-link-routes';
import { stub } from './utils/trial-fakes';

type Row = Record<string, unknown>;
const ROOT = path.join(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Production runs with the contracts switch off, so a grant is active at once
// (the test environment would otherwise default it on).
let savedContracts: string | undefined;
beforeAll(() => {
  savedContracts = process.env[FEATURE_CONTRACTS_ENABLED_ENV];
  process.env[FEATURE_CONTRACTS_ENABLED_ENV] = 'false';
});
afterAll(() => {
  if (savedContracts === undefined) delete process.env[FEATURE_CONTRACTS_ENABLED_ENV];
  else process.env[FEATURE_CONTRACTS_ENABLED_ENV] = savedContracts;
});

// ---------------------------------------------------------------------------
// G1, G2: the "New purchase" alert
// ---------------------------------------------------------------------------

const PACKAGE_NAME = 'Starter Plan';
const CLIENT_NAME = 'Sam Client';

/** One coach, one client of theirs, one package; Prisma in memory. */
function grantWorld(pkgOverrides: Row = {}) {
  const coach = randomUUID();
  const client = randomUUID();
  const pkgId = randomUUID();
  const users: Row[] = [
    { id: coach, role: 'coach', name: 'Coach Example', email: null, coach_id: null },
    { id: client, role: 'student', name: CLIENT_NAME, email: null, coach_id: coach },
  ];
  const packages: Row[] = [
    {
      id: pkgId,
      coach_id: coach,
      name: PACKAGE_NAME,
      amount_cents: 0,
      currency: 'usd',
      billing_type: 'one_time',
      duration_periods: null,
      is_active: true,
      archived_at: null,
      published_at: new Date('2026-12-01T00:00:00Z'),
      requires_contract: false,
      contract_template_id: null,
      ...pkgOverrides,
    },
  ];
  const purchases: Row[] = [];
  const markers: Row[] = [];
  const fanouts: Row[] = [];
  const byId = <T extends Row>(rows: T[], id: unknown) => rows.find((r) => r.id === id) ?? null;
  const db = {
    _purchases: purchases,
    user: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => byId(users, where.id)),
    },
    // The selling-coach filter (coachingCoachFor) is not modelled: the coach is
    // an ordinary coach the client is not blocked with.
    coachPackage: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => byId(packages, where.id)),
    },
    dunningState: { findFirst: jest.fn(async () => null) }, // no payment is open
    clientPurchase: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.id !== undefined
          ? byId(purchases, where.id)
          : (purchases.find((p) => p.idempotency_key === where.idempotency_key) ?? null),
      ),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: Row }) => ({
        ...purchases.find((p) => p.idempotency_key === where.idempotency_key),
      })),
      createMany: jest.fn(async ({ data }: { data: Row }) => {
        if (purchases.some((p) => p.idempotency_key === data.idempotency_key)) return { count: 0 };
        purchases.push({ id: randomUUID(), created_at: new Date(), ...data });
        return { count: 1 };
      }),
    },
    purchaseFanout: {
      upsert: jest.fn(async ({ create }: { create: Row }) => {
        fanouts.push({ ...create });
        return create;
      }),
      update: jest.fn(async () => ({})),
    },
    coachPackageContent: { findMany: jest.fn(async () => []) },
    scheduledDrop: {
      createMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
      update: jest.fn(async () => ({})),
    },
    dripResolverMarker: {
      // ON CONFLICT DO NOTHING on (purpose, purchase_id, content_id).
      createMany: jest.fn(async ({ data }: { data: Row[] }) => {
        let count = 0;
        for (const m of data) {
          const dupe = markers.some(
            (x) =>
              x.purpose === m.purpose &&
              x.purchase_id === m.purchase_id &&
              x.content_id === m.content_id,
          );
          if (!dupe) {
            markers.push({ ...m });
            count += 1;
          }
        }
        return { count };
      }),
    },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(db));
  const notifications = {
    createNotification: jest.fn(async (_input: Row): Promise<unknown> => ({ id: randomUUID() })),
    sendPush: jest.fn(async (_input: Row) => undefined),
  };
  const fanout = new PurchaseFanoutService(
    undefined,
    undefined,
    notifications as never,
    stub<never>(db),
  );
  const grants = new InviteGrantService(
    db as never,
    { write: jest.fn(async () => undefined) } as never,
    fanout,
  );
  return { coach, client, pkgId, db, notifications, fanout, grants };
}

// The alert is sent fire-and-forget after commit; let its two reads and three sends run.
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The three calls the "New purchase" alert makes at main: the in-app row, the
 * device push and the push row. Only `link` differs between a sale and a grant.
 */
function newPurchaseAlert(a: {
  coach: string;
  client: string;
  purchaseId: string;
  amountCents: number;
  body: string;
  link: string;
  /** FREE-PACKAGE-BE: what only the notice of a free package holds. */
  free?: Row;
}) {
  const payload = {
    purchase_id: a.purchaseId,
    buyer_id: a.client,
    package_name: PACKAGE_NAME,
    amount_cents: a.amountCents,
    currency: 'usd',
    ...a.free,
  };
  const kind = NotificationKind.COACH_NEW_PURCHASE;
  return {
    rows: [
      { user_id: a.coach, kind, body: a.body, payload, deep_link: a.link, channel: 'inapp' },
      {
        user_id: a.coach,
        kind,
        body: a.body,
        payload,
        deep_link: a.link,
        channel: 'push',
        push_twin: true,
      },
    ],
    pushes: [{ user_id: a.coach, kind, body: a.body, deep_link: a.link }],
  };
}

const sent = (n: ReturnType<typeof grantWorld>['notifications']) => ({
  rows: n.createNotification.mock.calls.map((c) => c[0]),
  pushes: n.sendPush.mock.calls.map((c) => c[0]),
});

describe('STRIPE-SETUP-FOLLOWUP-BE G1: a free grant alert opens the client, not a charge', () => {
  const binding = (w: ReturnType<typeof grantWorld>, mode: 'free' | 'prepaid'): CodeBinding => ({
    kind: 'profile',
    coach_id: w.coach,
    invite_code_id: null,
    code: 'JOINCODE1',
    package_id: w.pkgId,
    grant_mode: mode,
    coach_link: true,
  });

  // FREE-PACKAGE-BE (#DYN-E133): a package for nothing is not "bought", and who was a client already is not new.
  const joins = {
    body: `${CLIENT_NAME} is a new client. Free package: ${PACKAGE_NAME}.`,
    free: { is_free: true, is_new_client: true, title: 'New client' },
  };
  const isGiven = {
    body: `${CLIENT_NAME} has a new free package: ${PACKAGE_NAME}.`,
    free: { is_free: true, is_new_client: false, title: 'New free package' },
  };
  const cases: Array<
    [
      label: string,
      source: string,
      said: { body: string; free?: Row },
      run: (w: ReturnType<typeof grantWorld>) => Promise<unknown>,
    ]
  > = [
    [
      'a join by an invite code with a free grant',
      GRANT_SOURCE.INVITE_FREE,
      joins,
      (w) =>
        w.grants.grantForAttachedCode({
          clientUserId: w.client,
          coachUserId: w.coach,
          binding: binding(w, 'free'),
          redemption: 'new',
        }),
    ],
    [
      'a free code used by somebody who is a client already',
      GRANT_SOURCE.INVITE_FREE,
      isGiven,
      (w) =>
        w.grants.grantForAttachedCode({
          clientUserId: w.client,
          coachUserId: w.coach,
          binding: binding(w, 'free'),
          redemption: 'replay',
        }),
    ],
    [
      'an invite code with a prepaid grant (paid outside the app)',
      GRANT_SOURCE.INVITE_PREPAID,
      { body: `${CLIENT_NAME} just bought ${PACKAGE_NAME}` },
      (w) =>
        w.grants.grantForAttachedCode({
          clientUserId: w.client,
          coachUserId: w.coach,
          binding: binding(w, 'prepaid'),
          redemption: 'new',
        }),
    ],
    [
      'a free package claim',
      GRANT_SOURCE.FREE_PACKAGE_CLAIM,
      isGiven,
      (w) =>
        w.grants.claimFreePackage({ id: w.client, role: 'student', coach_id: w.coach }, w.pkgId),
    ],
  ];

  it.each(cases)(
    '%s: the coach alert links tgp://coach/clients/<client id>, and says what happened',
    async (_label, source, said, run) => {
      const w = grantWorld();
      const outcome = (await run(w)) as { status: string; purchase_id: string };
      await settle();

      expect(outcome.status).toBe('created');
      expect(w.db._purchases).toHaveLength(1);
      const purchase = w.db._purchases[0];
      expect(purchase.source).toBe(source);
      expect(purchase.id).toBe(outcome.purchase_id);

      const link = `tgp://coach/clients/${w.client}`;
      expect(sent(w.notifications)).toEqual(
        newPurchaseAlert({
          coach: w.coach,
          client: w.client,
          purchaseId: outcome.purchase_id,
          amountCents: 0,
          ...said,
          link,
        }),
      );
      // The phone opens that link on the coach's client page (ClientDetail).
      expect(resolveAppLink(incomingLinkPath(link) as string, 'coach')).toEqual({
        root: 'ClientsStack',
        screen: 'ClientDetail',
        params: { clientId: w.client, clientName: '' },
      });
    },
  );

  it('a repeat claim of the same free package sends no second alert', async () => {
    const w = grantWorld();
    const who = { id: w.client, role: 'student', coach_id: w.coach };
    await w.grants.claimFreePackage(who, w.pkgId);
    const again = await w.grants.claimFreePackage(who, w.pkgId);
    await settle();
    expect(again.status).toBe('already_active');
    expect(w.notifications.createNotification).toHaveBeenCalledTimes(2); // inapp + push row
    expect(w.notifications.sendPush).toHaveBeenCalledTimes(1);
  });
});

describe('FREE-PACKAGE-BE: the words when somebody gets a free package', () => {
  const FREE = GRANT_SOURCE.INVITE_FREE;
  /** One purchase row as it stands in the database, and what the coach reads of it. */
  const told = async (row: Row, who: Row = {}, pkg: Row = {}) => {
    const w = grantWorld(pkg);
    Object.assign((await w.db.user.findUnique({ where: { id: w.client } })) as Row, who);
    const id = randomUUID();
    w.db._purchases.push({
      ...{ id, client_user_id: w.client, coach_user_id: w.coach, package_id: w.pkgId },
      ...{ amount_cents: 0, currency: 'usd', source: null, created_at: new Date(), ...row },
    });
    await w.fanout.onPurchaseEntitled({ id }, { entrypoint: 'invite_grant' }, w.db as never);
    w.fanout.flushAlerts(id);
    await settle();
    const { rows, pushes } = sent(w.notifications);
    const bodies = [...rows, ...pushes].map((n) => n.body);
    expect(new Set(bodies).size).toBe(1);
    return { body: bodies[0], payload: rows[0].payload as Row };
  };
  const joined = { source: FREE, grant_metadata: { new_client: true } };

  it("the owner's sentence, letter for letter", async () => {
    const { body } = await told(joined, { name: 'Tess Howard' }, { name: 'Bad Knee Basics' });
    expect(body).toBe('Tess Howard is a new client. Free package: Bad Knee Basics.');
  });

  it.each([
    [
      'no name, an address',
      joined,
      { name: ' ', email: 'tess@example.com' },
      {},
      'tess@example.com is a new client. Free package: Starter Plan.',
    ],
    [
      'no name, a join',
      joined,
      { name: ' ' },
      {},
      'A new client joined. Free package: Starter Plan.',
    ],
    [
      'no name, a client already',
      { source: FREE },
      { name: null },
      {},
      'A client has a new free package: Starter Plan.',
    ],
    ['the package has no name, a join', joined, {}, { name: '' }, 'Sam Client is a new client.'],
    [
      'the package has no name, a client already',
      { source: FREE },
      {},
      { name: '' },
      'Sam Client has a new free package.',
    ],
    [
      'a package name with its own full stop',
      joined,
      {},
      { name: 'Ready, set, go!' },
      'Sam Client is a new client. Free package: Ready, set, go!',
    ],
  ])('%s: still a whole sentence', async (_what, row, who, pkg, words) => {
    expect((await told(row, who, pkg)).body).toBe(words);
  });

  it('a free trial of a paid package is a sale as before: nothing says free, and the title stays', async () => {
    const trial = { amount_cents: 4900, billing_type: 'recurring', trial_started_at: new Date() };
    const { body, payload } = await told(trial);
    expect(body).toMatch(/^Sam Client just bought Starter Plan/);
    expect(Object.keys(payload)).toEqual(
      expect.not.arrayContaining(['is_free', 'is_new_client', 'title']),
    );
  });
});

describe('STRIPE-SETUP-FOLLOWUP-BE G2: a Stripe sale keeps the charge page link', () => {
  it('a sale (source null) sends tgp://coach/purchases/<purchase id>, every field as at main', async () => {
    const w = grantWorld({ amount_cents: 4900 });
    const saleId = randomUUID();
    w.db._purchases.push({
      id: saleId,
      client_user_id: w.client,
      coach_user_id: w.coach,
      package_id: w.pkgId,
      amount_cents: 4900,
      currency: 'usd',
      source: null,
      created_at: new Date(),
    });

    await w.fanout.onPurchaseEntitled(
      { id: saleId },
      { entrypoint: 'in_app_hosted' },
      w.db as never,
    );
    w.fanout.flushAlerts(saleId);
    await settle();

    expect(sent(w.notifications)).toEqual(
      newPurchaseAlert({
        coach: w.coach,
        client: w.client,
        purchaseId: saleId,
        amountCents: 4900,
        body: `${CLIENT_NAME} just bought ${PACKAGE_NAME} ($49.00)`,
        link: `tgp://coach/purchases/${saleId}`,
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// G3: one alert per failed payout, and a different payout alerts again
// ---------------------------------------------------------------------------

const ACCOUNT = 'acct_test_setup1';
const COACH = 'coach-setup-followup';

function payoutWorld() {
  const processed: Row[] = [];
  const snapshots: Row[] = [];
  const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  const stub = {
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (processed.some((e) => e.stripe_event_id === data.stripe_event_id)) {
          throw Object.assign(new Error('dup'), { code: 'P2002' });
        }
        processed.push({ ...data });
        return data;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    // The coach's ConnectAccount (stripe_account_id is unique), coach not deleted.
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.stripe_account_id === ACCOUNT
          ? { coach_user_id: COACH, coach: { deleted_at: null } }
          : null,
      ),
    },
    payoutSnapshot: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const row = snapshots.find((s) => matches(s, where));
        return row ? { ...row } : null;
      }),
      findFirst: jest.fn(async ({ where }: { where: Row }) => {
        const row = snapshots.find((s) => matches(s, where));
        return row ? { ...row } : null;
      }),
      upsert: jest.fn(
        async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
          const row = snapshots.find((s) => matches(s, where));
          if (row) {
            Object.assign(row, update);
            return { ...row };
          }
          const made: Row = {
            id: `snap_${snapshots.length + 1}`,
            currency: 'usd',
            last_payout_stripe_id: null,
            last_payout_status: null,
            last_payout_amount_cents: null,
            ...create,
          };
          snapshots.push(made);
          return { ...made };
        },
      ),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const rows = snapshots.filter((s) => matches(s, where));
        for (const r of rows) {
          for (const [k, v] of Object.entries(data)) if (v !== undefined) r[k] = v;
        }
        return { count: rows.length };
      }),
    },
    notification: undefined as unknown as ReturnType<typeof notificationTableFrom>,
    $transaction: jest.fn(),
  };
  stub.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(stub));
  const notifications = { createNotification: jest.fn(async (_input: Row) => undefined) };
  stub.notification = notificationTableFrom(notifications.createNotification);
  const billing = new BillingService(
    stub as never,
    { capture: jest.fn(), identify: jest.fn() } as never,
    { write: jest.fn(async () => undefined), list: jest.fn(async () => []) } as never,
    undefined, // connect
    undefined, // checkoutWebhooks
    undefined, // email
    undefined, // guestCheckout
    undefined, // coachAiPacks
    notifications as never,
    undefined, // stripeApi
  );
  return { billing, notifications };
}

function payoutEvent(id: string, type: 'payout.failed' | 'payout.canceled', payoutId: string) {
  return {
    id,
    type,
    account: ACCOUNT,
    data: {
      object: {
        id: payoutId,
        object: 'payout',
        amount: 5000,
        currency: 'usd',
        arrival_date: 1_900_000_000,
        status: type.split('.')[1],
        failure_code: 'account_closed',
        failure_message: 'The bank account has been closed.',
      },
    },
  } as never;
}

describe('STRIPE-SETUP-FOLLOWUP-BE G3: a different failed payout of the same coach alerts again', () => {
  it.each([
    [
      'payout.failed',
      'payout_failed',
      'Bank payout failed: $50.00 did not reach your bank. This bank account cannot take payouts. Add a different bank account in Stripe.',
    ],
    [
      'payout.canceled',
      'payout_canceled',
      'Bank payout was canceled: $50.00 did not reach your bank. Reason: account_closed: The bank account has been closed..',
    ],
  ] as const)(
    '%s for payout A alerts once; the same outcome for payout B alerts once more, naming B',
    async (type, alertEvent, body) => {
      const { billing, notifications } = payoutWorld();

      await billing.handleEvent(payoutEvent('evt_test_g3_a', type, 'po_test_a'));
      await billing.handleEvent(payoutEvent('evt_test_g3_a2', type, 'po_test_a')); // same payout, new id
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);

      const result = await billing.handleEvent(payoutEvent('evt_test_g3_b', type, 'po_test_b'));

      expect(result).toEqual(expect.objectContaining({ processed: true }));
      const alerts = notifications.createNotification.mock.calls.map((c) => c[0] as Row);
      expect(alerts).toHaveLength(2);
      expect(alerts.map((a) => (a.payload as Row).stripe_payout_id)).toEqual([
        'po_test_a',
        'po_test_b',
      ]);
      expect(alerts[1]).toEqual(
        expect.objectContaining({
          user_id: COACH,
          kind: NotificationKind.COACH_ALERT,
          body,
          payload: expect.objectContaining({
            event: alertEvent,
            stripe_payout_id: 'po_test_b',
            stripe_event_id: 'evt_test_g3_b',
          }),
          channel: 'inapp',
        }),
      );
    },
  );
});

// ---------------------------------------------------------------------------
// D1-D5: the owner's Stripe set-up steps
// ---------------------------------------------------------------------------

/** The text of one `##` or `###` section of a Markdown file, heading included. */
function section(doc: string, heading: RegExp): string {
  const lines = doc.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  expect([String(heading), start >= 0]).toEqual([String(heading), true]);
  const level = (lines[start].match(/^#+/) as RegExpMatchArray)[0].length;
  const end = lines.findIndex(
    (l, i) =>
      i > start && /^#+ /.test(l) && (l.match(/^#+/) as RegExpMatchArray)[0].length <= level,
  );
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** Numbered `## N.` headings of docs/stripe-setup.md: number -> title. */
function topSections(doc: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of doc.matchAll(/^## (\d+)\. (.+)$/gm)) {
    expect([m[1], out.has(m[1])]).toEqual([m[1], false]); // every number once
    out.set(m[1], m[2]);
  }
  return out;
}

describe('STRIPE-SETUP-FOLLOWUP-BE D: the owner Stripe set-up steps', () => {
  const setup = read('docs/stripe-setup.md');
  const connect = read('docs/connect-setup.md');

  it('D1 every destination step picks the Snapshot payload, never Thin, and says why', () => {
    const steps = section(setup, /^### 2\.2 /);
    expect(steps).toMatch(/Payload format: \*\*Snapshot\*\*/);
    expect(steps).toMatch(/never \*\*Thin\*\*/);
    expect(steps).toMatch(/reads only snapshot events/);
    const step6 = section(connect, /^### 6\. /);
    expect(step6).toMatch(/\*\*Snapshot\*\*/);
    expect(step6).toMatch(/\*\*Thin\*\*/);
  });

  it('D2 the signing secret step gives a way through Stripe documents (Reveal, alone, then leave)', () => {
    for (const text of [section(setup, /^### 2\.2 /), section(connect, /^### 6\. /)]) {
      expect(text).not.toMatch(/never click Reveal/);
      expect(text).toMatch(/Reveal secret/);
      expect(text).toMatch(/no one else can see the screen/);
      expect(text).toMatch(/production-secrets/);
      expect(text).toMatch(/chat, a PR, a ticket or a command line/);
    }
  });

  it('D3 every pointer to a stripe-setup.md section names a section that exists, on the right topic', () => {
    const sections = topSections(setup);
    const titleOf = (n: string) => sections.get(n.split('.')[0]) ?? '';
    const rotation = [...sections].find(([, t]) => /Webhook secret rotation/.test(t))?.[0];
    expect(rotation).toBeDefined();

    // The two rotation pointers outside the doc.
    const envReason = (
      read('src/common/env-validation.ts').match(
        /name: 'STRIPE_WEBHOOK_SECRET_NEXT',[\s\S]*?reason:\s*'([^']*)'/,
      ) as RegExpMatchArray
    )[1];
    expect(envReason).toMatch(/docs\/stripe-setup\.md §\d+ for the rotation runbook/);
    expect(envReason).toContain(`docs/stripe-setup.md §${rotation} for the rotation runbook`);
    const envExample = read('.env.example').match(/docs\/stripe-setup\.md §\d+ for the runbook/g);
    expect(envExample).toEqual([`docs/stripe-setup.md §${rotation} for the runbook`]);

    // Every "stripe-setup.md §N" or "stripe-setup.md section N" anywhere names
    // an existing section; the webhook and rotation ones name the right topic.
    const files = [
      'src/common/env-validation.ts',
      '.env.example',
      ...fs
        .readdirSync(path.join(ROOT, 'docs'))
        .filter((f) => f.endsWith('.md'))
        .map((f) => `docs/${f}`),
    ];
    const bad: string[] = [];
    for (const f of files) {
      const text = read(f);
      for (const m of text.matchAll(
        /stripe-setup\.md`?\s*(?:§|section )(\d+)(?:\.\d+)?(?:[–-]\d+)?(?:\s*\(([^)]*)\))?/g,
      )) {
        const [, n, topic] = m;
        if (!sections.has(n)) bad.push(`${f}: ${m[0]} (no section ${n})`);
        if (topic && /webhook/i.test(topic) && !/2/.test(n))
          bad.push(`${f}: ${m[0]} (webhooks are 2.2)`);
      }
    }
    // Inside stripe-setup.md: every "§N", "section N" or "section N.M" exists.
    for (const m of setup.matchAll(/(ADR-\d+ )?(?:§|section )(\d+)(?:\.(\d+))?/g)) {
      const [, adr, n, sub] = m;
      if (adr) continue; // another document's numbering
      if (!sections.has(n)) bad.push(`stripe-setup.md: ${m[0]} (no section ${n})`);
      if (sub && !new RegExp(`^### ${n}\\.${sub} `, 'm').test(setup)) {
        bad.push(`stripe-setup.md: ${m[0]} (no section ${n}.${sub})`);
      }
    }
    // connect-setup.md's "section 2.2 step N" is the same-mode list.
    const steps2 = section(setup, /^### 2\.2 /)
      .split('\n')
      .filter((l) => /^\d+\. /.test(l));
    for (const m of connect.matchAll(/section 2\.2 step (\d+)/g)) {
      const step = steps2[Number(m[1]) - 1] ?? '';
      if (!/^\d+\. These server values must all come from the same Stripe mode/.test(step)) {
        bad.push(`connect-setup.md: ${m[0]} is "${step.slice(0, 40)}"`);
      }
    }
    expect(bad).toEqual([]);
    expect(titleOf('6')).toMatch(/separation/);
    // The staging tracker's webhook pointer names section 2.2.
    expect(read('docs/staging-execution-tracker.md')).not.toContain('§3 (webhooks)');
    expect(read('docs/staging-execution-tracker.md')).toMatch(/§2\.2 \(webhooks\)/);
  });

  it('D4 section 5.2 is local testing with the Stripe CLI and forwards platform and Connect events', () => {
    const local = section(setup, /^### 5\.2 /);
    const heading = local.split('\n')[0];
    expect(heading).toMatch(/local/i);
    expect(heading).toMatch(/Stripe CLI/);
    expect(heading).not.toMatch(/staging/i);
    const listen = local.split('\n').filter((l) => /^stripe listen /.test(l.trim()));
    expect(listen).toHaveLength(1);
    expect(listen[0]).toMatch(/--all-snapshot/);
    expect(listen[0]).toMatch(/--forward-to localhost:3000\/api\/v1\/webhooks\/stripe/);
    expect(listen[0]).toMatch(/--forward-connect-to localhost:3000\/api\/v1\/webhooks\/stripe/);
    expect(local).toMatch(/never the production server/);
  });

  it('D5 section 3 sets production values through owner-approved workflows on the fly.toml app, never a typed command', () => {
    const app = (read('fly.toml').match(/^app = '([^']+)'/m) as RegExpMatchArray)[1];
    const howTo = section(setup, /^### Setting production values/);
    expect(howTo).toContain(app);
    expect(howTo).toContain('production-secrets');
    expect(howTo).toContain('Fly Secrets Set (operator)');
    expect(howTo).toContain('Fly Env Sync (operator)');
    for (const name of [
      'STRIPE_SECRET_KEY',
      'STRIPE_PUBLISHABLE_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_CONNECT_WEBHOOK_SECRET',
    ]) {
      expect([name, howTo.includes(name)]).toEqual([name, true]);
    }
    // No Stripe value typed on a command line, and no other Fly app named,
    // anywhere in the file (the rotation steps included).
    expect(setup).not.toMatch(/fly secrets set[^\n]*STRIPE_\w+=/);
    expect(setup).not.toMatch(/-a growth-project-backend/);
    expect(setup).not.toMatch(/^### Setting prod secrets \(Fly\)/m);
  });
});
