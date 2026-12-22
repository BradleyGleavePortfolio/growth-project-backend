// STRIPE-WEBHOOK-GUARD-BE (OR-1221-G1, sweep finding F1). POST /v1/webhooks/stripe
// must refuse, with a 400 and one closed-code error log, a signed event that
// Stripe rendered in an API family other than the one the server pins
// (2024-09-30.acacia), BEFORE BillingService.handleEvent writes its
// StripeProcessedEvent dedup row, so it is never claimed silently. A refused
// event does not come back by itself: a destination's version is set only when
// it is created (docs.stripe.com/upgrades), so a fix is a new destination;
// Stripe's retries go to the old destination in its old version and are
// refused again; once the old one is disabled Stripe does not re-send events
// that got a 400 (docs.stripe.com/webhooks/versioning). Refused events come
// back only by a rollback of this check inside Stripe's retry window or a
// manual resend from the Dashboard.
// An older dated version with no family name is accepted with one warning
// (operator amendment to OR-1221-G1: refusing it would refuse every event if a
// destination were still on an older version). Events below use Stripe's real
// Event shape (id, object 'event', api_version, livemode, created, type,
// data.object; https://docs.stripe.com/api/events/object).
import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { BillingService } from '../src/billing/billing.service';
import { StripeWebhookController } from '../src/billing/stripe-webhook.controller';
import { signStripePayload } from '../src/billing/stripe-signature';

const SECRET = 'test-signing-secret-api-version';
const REFUSED = 'stripe_webhook_api_version_refused';
const OLD = 'stripe_webhook_api_version_old';

type Row = Record<string, unknown>;

// A Prisma stand-in for BillingService.handleEvent: every model answers "no
// row" (null / [] / count 0) except StripeProcessedEvent, whose creates are
// kept so a test can see whether a dedup row was written.
function makePrisma() {
  const dedupRows: Row[] = [];
  const generic = (): Row =>
    new Proxy<Row>(
      {},
      {
        get: (_target, op) =>
          jest.fn(async (args?: { data?: Row }) => {
            if (op === 'findMany') return [];
            if (op === 'count') return 0;
            if (op === 'updateMany' || op === 'deleteMany') return { count: 0 };
            if (op === 'create' || op === 'update' || op === 'upsert') return args?.data ?? {};
            return null;
          }),
      },
    );
  const base: Row = {
    dedupRows,
    stripeProcessedEvent: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: Row }) => {
        dedupRows.push(data);
        return data;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const prisma: Row = new Proxy(base, {
    get: (target, key: string) => {
      if (!(key in target)) target[key] = generic();
      return target[key];
    },
  });
  base.$transaction = jest.fn(async (cb: (tx: Row) => Promise<unknown>) => cb(prisma));
  return { prisma, dedupRows };
}

function makeController() {
  const { prisma, dedupRows } = makePrisma();
  const analytics = { capture: jest.fn(), identify: jest.fn() };
  const audit = { write: jest.fn(async () => undefined), list: jest.fn(async () => []) };
  const billing = new BillingService(
    prisma as unknown as ConstructorParameters<typeof BillingService>[0],
    analytics as unknown as ConstructorParameters<typeof BillingService>[1],
    audit as unknown as ConstructorParameters<typeof BillingService>[2],
  );
  const handleEvent = jest.spyOn(billing, 'handleEvent');
  return { controller: new StripeWebhookController(billing), handleEvent, dedupRows };
}

// An invoice.paid event exactly as a 2024-09-30.acacia destination sends it.
function event(apiVersion: unknown, omitVersion = false): Row {
  const evt: Row = {
    id: 'evt_api_version_1',
    object: 'event',
    api_version: apiVersion,
    created: 1766300000,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_api_version_1',
        object: 'invoice',
        customer: 'cus_api_version_1',
        subscription: 'sub_api_version_1',
        status: 'paid',
        amount_paid: 4900,
        currency: 'usd',
        payment_intent: 'pi_api_version_1',
      },
    },
  };
  if (omitVersion) delete evt.api_version;
  return evt;
}

function request(raw: string): Request {
  return { rawBody: Buffer.from(raw, 'utf8') } as unknown as Request;
}

async function deliver(
  controller: StripeWebhookController,
  evt: Row,
  secret = SECRET,
): Promise<unknown> {
  const raw = JSON.stringify(evt);
  return controller.stripe(request(raw), signStripePayload({ payload: raw, secret }));
}

describe('STRIPE-WEBHOOK-GUARD-BE: the Stripe webhook checks the event API version', () => {
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;

  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warnLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    jest.restoreAllMocks();
  });

  const logLines = (spy: jest.SpyInstance, code: string): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((line) => line.includes(code));

  // A signed event that must be refused: 400, no handleEvent, no dedup row,
  // exactly one closed-code error line (returned), no warning.
  async function refusedLine(evt: Row): Promise<string> {
    errorLog.mockClear();
    warnLog.mockClear();
    const { controller, handleEvent, dedupRows } = makeController();
    const err = await deliver(controller, evt).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getStatus()).toBe(400);
    // The dedup row first: a check placed after handleEvent fails here.
    expect(dedupRows).toHaveLength(0);
    expect(handleEvent).not.toHaveBeenCalled();
    const lines = logLines(errorLog, REFUSED);
    expect(lines).toHaveLength(1);
    // Never the body: no invoice, customer or subscription id in the line.
    expect(lines[0]).not.toContain('in_api_version_1');
    expect(lines[0]).not.toContain('cus_api_version_1');
    expect(logLines(warnLog, OLD)).toHaveLength(0);
    return lines[0];
  }

  async function expectRefused(apiVersion: string) {
    const line = await refusedLine(event(apiVersion));
    expect(line).toContain(JSON.stringify(apiVersion));
    expect(line).toContain('invoice.paid');
  }

  async function expectAccepted(evt: Row) {
    const { controller, handleEvent, dedupRows } = makeController();
    await expect(deliver(controller, evt)).resolves.toMatchObject({ processed: true });
    expect(handleEvent).toHaveBeenCalledTimes(1);
    // Passed on unchanged: the parsed body, byte for byte.
    expect(handleEvent.mock.calls[0][0]).toEqual(JSON.parse(JSON.stringify(evt)));
    expect(dedupRows).toEqual([{ stripe_event_id: 'evt_api_version_1', type: 'invoice.paid' }]);
    expect(logLines(errorLog, REFUSED)).toHaveLength(0);
  }

  it('(v1, failed before) a newer family (2025-03-31.basil) is refused with 400 before handleEvent: no dedup row, one closed-code log', async () => {
    await expectRefused('2025-03-31.basil');
  });

  it.each([
    '2026-01-28.clover',
    '2026-12-16.endive',
    'latest',
    '2024-09-30.',
    '2024-09-30.Acacia',
    '2024-9-30.acacia',
    '',
  ])(
    '(v2, failed before) an unknown family or malformed version %p is refused the same way',
    async (apiVersion) => {
      await expectRefused(apiVersion);
    },
  );

  it('(v2, failed before) a dated version on or after 2024-09-30 with no family name is refused', async () => {
    await expectRefused('2024-09-30');
    await expectRefused('2025-06-30');
  });

  it.each(['2024-09-30.acacia', '2025-02-24.acacia'])(
    '(v3) %p (the acacia family) passes to handleEvent unchanged, with no warning',
    async (apiVersion) => {
      await expectAccepted(event(apiVersion));
      expect(warnLog).not.toHaveBeenCalledWith(expect.stringContaining(OLD));
    },
  );

  it('(v3) every version the server pins for its own Stripe calls is the accepted one (drift guard)', async () => {
    const read = (...parts: string[]) =>
      readFileSync(join(__dirname, '..', 'src', ...parts), 'utf8');
    const files = [
      read('connect', 'stripe-connect-api.service.ts'),
      read('billing', 'stripe-api.service.ts'),
      read('payouts-v2', 'stripe-connect.provider.ts'),
    ];
    const pins: string[] = [];
    for (const src of files) {
      // The file's pinned constant ...
      const constant = /STRIPE_API_VERSION = '([^']+)'/.exec(src)?.[1];
      expect(constant).toBeDefined();
      pins.push(constant ?? '');
      // ... and every Stripe-Version header: a literal is a pin of its own
      // (the ephemeral key call today); otherwise it must send the constant.
      for (const [, value] of src.matchAll(/'Stripe-Version':\s*([^,\n]+)/g)) {
        if (value.startsWith("'")) pins.push(value.slice(1, -1));
        else expect(value).toMatch(/(^|\.)STRIPE_API_VERSION$/);
      }
    }
    expect(pins.length).toBeGreaterThanOrEqual(3);
    expect(pins).toEqual(pins.map(() => '2024-09-30.acacia'));
    await expectAccepted(event(pins[0]));
  });

  it.each([
    ['missing', undefined, true],
    ['null', null, false],
    ['a number', 20240930, false],
    ['an object', { family: 'basil' }, false],
  ])('(v4) api_version %s passes to handleEvent unchanged', async (_label, value, omit) => {
    await expectAccepted(event(value, omit));
    expect(warnLog).not.toHaveBeenCalledWith(expect.stringContaining(OLD));
  });

  it.each(['2024-06-20', '2023-10-16', '2019-02-19'])(
    '(v5, log failed before) an older dated version %p with no family passes, with one closed-code warning',
    async (apiVersion) => {
      await expectAccepted(event(apiVersion));
      const lines = logLines(warnLog, OLD);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(JSON.stringify(apiVersion));
      expect(lines[0]).toContain('invoice.paid');
    },
  );

  // LS-1316-1 C1: the end anchor, every event type (not invoices only) and the
  // log cut, each pinned by a case.
  it.each([
    ['an extra part after the family', '2024-09-30.acacia.x', 'invoice.paid'],
    ['acacia with a trailing newline', '2024-09-30.acacia\n', 'invoice.paid'],
    ['a refused version on a PaymentIntent event', '2025-03-31.basil', 'payment_intent.succeeded'],
    ['a refused version on a payout event', '2025-03-31.basil', 'payout.paid'],
    ['a 200-character version', `2025-03-31.${'b'.repeat(189)}`, 'invoice.paid'],
  ])('(v7) %s is refused, with one short log line', async (_label, apiVersion, type) => {
    const line = await refusedLine({ ...event(apiVersion), type });
    expect(line).toContain(`version=${JSON.stringify(apiVersion.slice(0, 64))}`);
    expect(line).toContain(`type=${JSON.stringify(type)}`);
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThan(200);
  });

  // LS-1316-1 N2: the log value never throws and never runs long, whatever
  // the type of the value, so a signed body with a non-string type gets the
  // 400, not a 500.
  it.each([
    ['a 5,000-item array', Array.from({ length: 5000 }, () => 'invoice.paid')],
    ['an object whose toString is not a function', { toString: 'invoice.paid' }],
    ['a nested array holding such an object', [[['invoice.paid', { toString: 1 }]]]],
    ['a number', 20240930],
  ])(
    '(v8) a refused version with a type that is %s gets the 400 and one short log line',
    async (_label, type) => {
      const line = await refusedLine({ ...event('2025-03-31.basil'), type });
      expect(line).toContain(`version=${JSON.stringify('2025-03-31.basil')}`);
      expect(line).not.toContain('\n');
      expect(line.length).toBeLessThan(200);
    },
  );

  it('(v6) a bad signature still gets the signature 400 before any version check', async () => {
    const { controller, handleEvent, dedupRows } = makeController();
    const err = await deliver(controller, event('2025-03-31.basil'), 'another-secret').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toMatch(/^Stripe signature/);
    expect(handleEvent).not.toHaveBeenCalled();
    expect(dedupRows).toHaveLength(0);
    expect(logLines(errorLog, REFUSED)).toHaveLength(0);
  });
});
