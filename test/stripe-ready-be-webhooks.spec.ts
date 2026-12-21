/**
 * STRIPE-READY-BE (owner list item 23, #ALM-E130): Stripe webhook events.
 *
 * W1  every Stripe event type the server code acts on is listed in
 *     docs/stripe-setup.md section 2.2 (fails when a handler gains a type the
 *     doc does not list).
 * W2  the doc splits them into the platform destination ("Your account") and
 *     the connected-accounts destination; account, capability and payout
 *     events come from connected accounts, the rest from the platform.
 * W3  connected-account events arrive through a second Stripe destination with
 *     its own signing secret: STRIPE_CONNECT_WEBHOOK_SECRET is accepted as an
 *     optional second secret; unset means only the platform secret is checked.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException } from '@nestjs/common';
import { StripeWebhookController } from '../src/billing/stripe-webhook.controller';
import { resolveStripeWebhookSecrets, signStripePayload } from '../src/billing/stripe-signature';

const ROOT = path.join(__dirname, '..');

// A Stripe event type as the handlers spell it: 'object.action' or 'object.sub.action'.
const EVENT_RE =
  /'((?:checkout\.session|payment_intent|invoice|customer\.subscription|customer|charge\.dispute|charge\.refund|charge|refund|transfer|payout|account\.application|account|capability|setup_intent)\.[a-z_]+)'/g;

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      out.push(...srcFiles(p));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(p);
    }
  }
  return out;
}

/** Every Stripe event type literal in server code, with the files that name it. */
function handledTypes(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of srcFiles(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(EVENT_RE)) {
      const rel = path.relative(ROOT, file);
      found.set(m[1], [...new Set([...(found.get(m[1]) ?? []), rel])]);
    }
  }
  return found;
}

function docSection(): { platform: string[]; connected: string[]; text: string } {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'stripe-setup.md'), 'utf8');
  const start = doc.indexOf('### 2.2');
  const end = doc.indexOf('### 2.3');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const text = doc.slice(start, end);
  const lines = text.split('\n');
  const split = lines.findIndex((l) => /^#### .*Connected accounts/i.test(l));
  expect(split).toBeGreaterThan(-1);
  const pick = (part: string[]) => [
    ...new Set(
      part.flatMap((l) =>
        /^\s*- /.test(l) ? [...l.matchAll(/`([a-z_]+(?:\.[a-z_]+)+)`/g)].map((m) => m[1]) : [],
      ),
    ),
  ];
  return { platform: pick(lines.slice(0, split)), connected: pick(lines.slice(split)), text };
}

const CONNECTED = /^(account|capability|payout)\./;

describe('STRIPE-READY-BE webhook event list (docs/stripe-setup.md 2.2)', () => {
  it('W0 the scan finds the handlers (sanity: the main webhook dispatch is in reach)', () => {
    const types = handledTypes();
    for (const t of [
      'checkout.session.completed',
      'payment_intent.succeeded',
      'invoice.paid',
      'account.updated',
      'payout.paid',
    ]) {
      expect(types.has(t)).toBe(true);
    }
  });

  it('W1 every event type a handler acts on is listed in section 2.2', () => {
    const { platform, connected } = docSection();
    const listed = new Set([...platform, ...connected]);
    const missing = [...handledTypes().entries()]
      .filter(([t]) => !listed.has(t))
      .map(([t, files]) => `${t} (${files.join(', ')})`);
    expect(missing).toEqual([]);
  });

  it('W2 connected-account events are under the connected-accounts destination; the rest under the platform one', () => {
    const { platform, connected } = docSection();
    const handled = [...handledTypes().keys()];
    expect(connected.filter((t) => !CONNECTED.test(t))).toEqual([]);
    expect(platform.filter((t) => CONNECTED.test(t))).toEqual([]);
    expect(handled.filter((t) => CONNECTED.test(t)).filter((t) => !connected.includes(t))).toEqual(
      [],
    );
    expect(platform.filter((t) => connected.includes(t))).toEqual([]);
  });

  it('W2b both destinations point at the one endpoint path and the connected one names its secret', () => {
    const { text } = docSection();
    expect(text).toContain('/api/v1/webhooks/stripe');
    expect(text).toContain('STRIPE_CONNECT_WEBHOOK_SECRET');
  });
});

describe('STRIPE-READY-BE STRIPE_CONNECT_WEBHOOK_SECRET (second accepted signing secret)', () => {
  const PLATFORM = 'test-platform-signing-key-0001';
  const CONNECT = 'test-connect-signing-key-0002';
  const WRONG = 'test-wrong-signing-key-0003';
  const KEYS = [
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_WEBHOOK_SECRET_NEXT',
    'STRIPE_CONNECT_WEBHOOK_SECRET',
  ] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const event = JSON.stringify({
    id: 'evt_test_1',
    type: 'account.updated',
    account: 'acct_test_1',
    data: { object: { id: 'acct_test_1' } },
  });

  async function deliver(secret: string) {
    const billing = { handleEvent: jest.fn(async () => ({ processed: true })) };
    const ctrl = new StripeWebhookController(billing as never);
    const req = { rawBody: Buffer.from(event, 'utf8') };
    const sig = signStripePayload({ payload: event, secret });
    try {
      const out = await ctrl.stripe(req as never, sig);
      return { out, err: null, calls: billing.handleEvent.mock.calls.length };
    } catch (err) {
      return { out: null, err, calls: billing.handleEvent.mock.calls.length };
    }
  }

  it('S1 both set: an event signed with the connected-accounts secret is accepted', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT;
    const r = await deliver(CONNECT);
    expect(r.err).toBeNull();
    expect(r.calls).toBe(1);
  });

  it('S2 both set: an event signed with the platform secret is still accepted', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT;
    const r = await deliver(PLATFORM);
    expect(r.err).toBeNull();
    expect(r.calls).toBe(1);
  });

  it('S3 both set: a wrong secret is refused with 400 and nothing is handled', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT;
    const r = await deliver(WRONG);
    expect(r.err).toBeInstanceOf(BadRequestException);
    expect(r.calls).toBe(0);
  });

  it('S4 connect secret unset: only the platform secret is checked (a connect-signed event is refused)', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM;
    const r = await deliver(CONNECT);
    expect(r.err).toBeInstanceOf(BadRequestException);
    expect(r.calls).toBe(0);
    expect(resolveStripeWebhookSecrets()).toEqual([PLATFORM]);
  });

  it('S5 the resolver lists the connect secret after the platform ones, trims it and drops a blank one', () => {
    expect(
      resolveStripeWebhookSecrets({
        STRIPE_WEBHOOK_SECRET: PLATFORM,
        STRIPE_CONNECT_WEBHOOK_SECRET: ` ${CONNECT} `,
      } as NodeJS.ProcessEnv),
    ).toEqual([PLATFORM, CONNECT]);
    expect(
      resolveStripeWebhookSecrets({
        STRIPE_WEBHOOK_SECRET: PLATFORM,
        STRIPE_CONNECT_WEBHOOK_SECRET: '   ',
      } as NodeJS.ProcessEnv),
    ).toEqual([PLATFORM]);
  });

  it('S6 a refused signature never echoes a secret value', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT;
    const r = await deliver(WRONG);
    const msg = JSON.stringify((r.err as BadRequestException).getResponse());
    for (const s of [PLATFORM, CONNECT, WRONG]) expect(msg).not.toContain(s);
  });

  it('S7 the env registry knows STRIPE_CONNECT_WEBHOOK_SECRET as an optional setting', async () => {
    const { ENV_RULES } = await import('../src/common/env-validation');
    const row = ENV_RULES.find((r) => r.name === 'STRIPE_CONNECT_WEBHOOK_SECRET');
    expect(row?.tier).toBe('optional');
  });
});

describe('STRIPE-READY-BE a connected-account payout event names its account on the envelope', () => {
  // Stripe puts the coach's connected account id on the event (event.account),
  // not on the Payout object, for events from a "Connected accounts" destination.
  async function onPayout(event: Record<string, unknown>) {
    const { RefundDisputeHandlerService } =
      await import('../src/checkout/refund-dispute-handler.service');
    const recordPayoutEvent = jest.fn(async () => null);
    const svc = Object.create(RefundDisputeHandlerService.prototype) as Record<string, unknown>;
    svc.payoutReadiness = { recordPayoutEvent };
    const out = await (svc.onPayoutEvent as (e: unknown) => Promise<unknown>).call(svc, event);
    return { out, recordPayoutEvent };
  }

  it('P1 payout.paid with the account on the envelope updates that coach payout mirror', async () => {
    const { out, recordPayoutEvent } = await onPayout({
      id: 'evt_test_p1',
      type: 'payout.paid',
      account: 'acct_test_coach1',
      data: { object: { id: 'po_test_1', amount: 5000, arrival_date: 1_900_000_000 } },
    });
    expect(out).toEqual({ claimed: true });
    expect(recordPayoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stripe_account_id: 'acct_test_coach1',
        payout_id: 'po_test_1',
        status: 'paid',
      }),
    );
  });

  it('P2 a payout with no connected account anywhere is the platform own payout: ignored', async () => {
    const { out, recordPayoutEvent } = await onPayout({
      id: 'evt_test_p2',
      type: 'payout.paid',
      data: { object: { id: 'po_test_2', amount: 5000 } },
    });
    expect(out).toEqual({ claimed: false, reason: 'platform_payout' });
    expect(recordPayoutEvent).not.toHaveBeenCalled();
  });
});
