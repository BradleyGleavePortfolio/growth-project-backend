import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';

// EPHKEY-BUCKET-BE (ruling OR-1221-J1): the Idempotency-Key that
// createEphemeralKey sends to Stripe carries a 30-minute time bucket.
//
// Stripe answers a repeated Idempotency-Key with its saved first response for
// at least 24 hours, and a customer ephemeral key lives about 1 hour. Every
// caller passes a fixed key per client attempt, so before this change a Buy
// tap more than an hour after the first one got Stripe's saved, expired key
// back. With the bucket, a replayed key is at most 30 minutes old (at least
// 30 minutes left), and retries inside one bucket still collapse (R19).
//
// The fake fetch records every request and answers with a Stripe-shaped
// ephemeral key body; nothing reaches the network.

const MINUTE = 60_000;
const BUCKET_MS = 30 * MINUTE;
// 10:00:00Z on 2026-12-21, on a 30-minute boundary and two hours past a
// 24-hour boundary, so "61 minutes later" stays inside one UTC day.
const T0 = Date.UTC(2026, 11, 21, 10, 0, 0);
// Built from parts so no key-shaped literal sits in the source.
const TEST_SECRET = ['sk', 'test', 'ephkeybucket'].join('_');

type Sent = { url: string; method: string; headers: Record<string, string>; body: string };

function stripeEphemeralKeyBody(customer: string, nowMs: number): string {
  const created = Math.floor(nowMs / 1000);
  return JSON.stringify({
    id: `ephkey_${created}`,
    object: 'ephemeral_key',
    associated_objects: [{ type: 'customer', id: customer }],
    created,
    expires: created + 3600,
    livemode: false,
    secret: `ek_test_${created}`,
  });
}

// Sets the injected clock. On a service without the clock member the field
// is inert, so the cases that hold on main stay green there.
class Recording extends StripeConnectApiService {
  sent: Sent[] = [];
  nowMs = T0;
  protected ephemeralKeyClock = (): number => this.nowMs;
  protected fetchImpl: typeof fetch = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? '');
    this.sent.push({ url: String(input), method: String(init?.method), headers, body });
    const customer = new URLSearchParams(body).get('customer') ?? '';
    return new Response(stripeEphemeralKeyBody(customer, this.nowMs), { status: 200 });
  };
}

// No clock override: the service's own clock (Date.now) is used.
class RecordingRealClock extends StripeConnectApiService {
  sent: Sent[] = [];
  protected fetchImpl: typeof fetch = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? '');
    this.sent.push({ url: String(input), method: String(init?.method), headers, body });
    return new Response(stripeEphemeralKeyBody('cus_real', Date.now()), { status: 200 });
  };
}

// One fresh service per call (as two separate requests would reach it), the
// clock set to the given time. Returns the Idempotency-Key that reached Stripe.
async function keySentAt(
  atMs: number,
  callerKey: string,
  customer = 'cus_ephkey',
): Promise<string> {
  const api = new Recording();
  api.nowMs = atMs;
  await api.createEphemeralKey(customer, callerKey);
  expect(api.sent).toHaveLength(1);
  return api.sent[0].headers['Idempotency-Key'];
}

describe('EPHKEY-BUCKET-BE: createEphemeralKey sends a 30-minute bucketed Idempotency-Key', () => {
  const prev = process.env.STRIPE_SECRET_KEY;
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = TEST_SECRET;
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = prev;
  });

  const CALLER_KEY = 'stripe-idempotency-client-1-0b9c2f1e-ephkey';

  it('(k1) same caller key, 10 minutes apart inside one 30-minute bucket: the SAME Idempotency-Key (a retry still collapses, R19)', async () => {
    const first = await keySentAt(T0 + 5 * MINUTE, CALLER_KEY);
    const second = await keySentAt(T0 + 15 * MINUTE, CALLER_KEY);
    expect(second).toBe(first);
  });

  it('(k2) same caller key, 61 minutes apart: DIFFERENT Idempotency-Keys, so Stripe cannot replay an expired key', async () => {
    const first = await keySentAt(T0 + 5 * MINUTE, CALLER_KEY);
    const second = await keySentAt(T0 + 66 * MINUTE, CALLER_KEY);
    expect(second).not.toBe(first);
  });

  it('(k3a) same caller key, one second either side of a bucket boundary: different Idempotency-Keys', async () => {
    const boundary = T0 + BUCKET_MS;
    const before = await keySentAt(boundary - 1000, CALLER_KEY);
    const after = await keySentAt(boundary, CALLER_KEY);
    expect(after).not.toBe(before);
  });

  it('(k3b) same bucket, different caller keys: different Idempotency-Keys', async () => {
    const a = await keySentAt(T0 + 5 * MINUTE, 'tgp-sub-client-1-key-a-ephkey');
    const b = await keySentAt(T0 + 5 * MINUTE, 'tgp-sub-client-1-key-b-ephkey');
    expect(b).not.toBe(a);
  });

  it("(k4) the key that reaches Stripe starts with the caller's key and stays within Stripe's 255 characters for a 200-character caller key", async () => {
    const callerKey = `tgp-card-setup-${'k'.repeat(185)}`;
    expect(callerKey).toHaveLength(200);
    const sent = await keySentAt(T0 + 5 * MINUTE, callerKey);
    expect(sent.startsWith(callerKey)).toBe(true);
    expect(sent.length).toBeLessThanOrEqual(255);
  });

  it('(k5) an empty caller key still throws the R19 error before any fetch', async () => {
    const api = new Recording();
    await expect(api.createEphemeralKey('cus_ephkey', '')).rejects.toThrow(
      'createEphemeralKey requires an idempotencyKey (R19)',
    );
    expect(api.sent).toHaveLength(0);
  });

  it("(k6) the request is unchanged apart from the key: POST /v1/ephemeral_keys, Stripe-Version exactly '2024-09-30.acacia', body exactly customer=<id>, the secret passed through", async () => {
    const api = new Recording();
    api.nowMs = T0 + 5 * MINUTE;
    const result = await api.createEphemeralKey('cus_k6', CALLER_KEY);
    expect(api.sent).toHaveLength(1);
    const [req] = api.sent;
    expect(req.url).toBe('https://api.stripe.com/v1/ephemeral_keys');
    expect(req.method).toBe('POST');
    expect(req.headers['Stripe-Version']).toBe('2024-09-30.acacia');
    expect(req.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(req.headers.Authorization).toBe(`Bearer ${TEST_SECRET}`);
    expect(req.body).toBe('customer=cus_k6');
    expect(Object.keys(req.headers).sort()).toEqual(
      ['Authorization', 'Content-Type', 'Idempotency-Key', 'Stripe-Version'].sort(),
    );
    expect(result).toEqual({ secret: `ek_test_${Math.floor((T0 + 5 * MINUTE) / 1000)}` });
  });

  it("(k7) the bucket comes from the service's own clock at call time, not at construction: one instance, two calls 61 minutes apart, different keys", async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(T0);
    const api = new RecordingRealClock();
    clock.mockReturnValue(T0 + 5 * MINUTE);
    await api.createEphemeralKey('cus_real', CALLER_KEY);
    clock.mockReturnValue(T0 + 66 * MINUTE);
    await api.createEphemeralKey('cus_real', CALLER_KEY);
    expect(api.sent).toHaveLength(2);
    expect(api.sent[1].headers['Idempotency-Key']).not.toBe(api.sent[0].headers['Idempotency-Key']);
    expect(api.sent[1].headers['Idempotency-Key'].startsWith(CALLER_KEY)).toBe(true);
  });
});
