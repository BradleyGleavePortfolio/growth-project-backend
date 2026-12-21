import { Test } from '@nestjs/testing';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';

// LS-1317-1 (lens LS, round 1) attack cases for b#1317, EPHKEY-BUCKET-BE.
//
// A fake Stripe keeps the first answer for each Idempotency-Key for 24 hours
// and replays it (Stripe's documented idempotency rule), and mints customer
// ephemeral keys that expire 3600 seconds after they are created (Stripe's
// create example). Each "machine" is one server process with its own clock.
// Nothing reaches the network.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BUCKET_MS = 30 * MINUTE;
// 10:00:00Z on 2026-12-21, on a 30-minute boundary.
const T0 = Date.UTC(2026, 11, 21, 10, 0, 0);
// Built from parts so no key-shaped literal sits in the source.
const TEST_SECRET = ['sk', 'test', 'ls1317attack'].join('_');
const UUID_A = '0b9c2f1e-7a51-4c0e-9d3b-2f6a8e4c1d77';
const UUID_B = '5e2d9a40-1c3b-4f8e-a6d2-9b7c0e1f3a58';
// The longest caller key in src today (checkout.service.ts, one-time checkout).
const LONGEST_REAL_CALLER_KEY = `stripe-idempotency-${UUID_A}-${UUID_B}-ephkey`;
// The subscription caller key (finishBound and tryReuse send the same one).
const SUB_CALLER_KEY = `tgp-sub-${UUID_A}-${UUID_B}-ephkey`;

type Minted = { secret: string; created: number; expires: number };

class FakeStripe {
  private readonly saved = new Map<string, { at: number; answer: Minted }>();
  realNow = T0;
  minted = 0;
  sentKeys: string[] = [];

  answer(idempotencyKey: string): Minted {
    this.sentKeys.push(idempotencyKey);
    const hit = this.saved.get(idempotencyKey);
    if (hit && this.realNow - hit.at < 24 * HOUR) return hit.answer;
    this.minted += 1;
    const created = Math.floor(this.realNow / 1000);
    const answer = { secret: `ek_test_ls${this.minted}`, created, expires: created + 3600 };
    this.saved.set(idempotencyKey, { at: this.realNow, answer });
    return answer;
  }

  // Seconds of life the key has left at the current real time.
  lifeLeftSec(secret: string): number {
    for (const { answer } of this.saved.values()) {
      if (answer.secret === secret) return answer.expires - Math.floor(this.realNow / 1000);
    }
    throw new Error(`unknown key ${secret}`);
  }
}

// One server machine whose clock is real time plus `skewMs`.
class Machine extends StripeConnectApiService {
  skewMs = 0;
  clockReads = 0;
  constructor(private readonly stripe: FakeStripe) {
    super();
  }
  protected ephemeralKeyClock = (): number => {
    this.clockReads += 1;
    return this.stripe.realNow + this.skewMs;
  };
  protected fetchImpl: typeof fetch = async (_input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const a = this.stripe.answer(headers['Idempotency-Key']);
    return new Response(
      JSON.stringify({
        id: `ephkey_${a.created}`,
        object: 'ephemeral_key',
        created: a.created,
        expires: a.expires,
        livemode: false,
        secret: a.secret,
      }),
      { status: 200 },
    );
  };
}

async function keySentAt(atMs: number, callerKey: string): Promise<string> {
  const stripe = new FakeStripe();
  stripe.realNow = atMs;
  await new Machine(stripe).createEphemeralKey('cus_ls1317', callerKey);
  expect(stripe.sentKeys).toHaveLength(1);
  return stripe.sentKeys[0];
}

describe('LS-1317-1 attacks on the 30-minute ephemeral key bucket', () => {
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

  it('(X1) OR-1221-J1 path 3: Buy, then Buy again 61 minutes later with the same caller key, gets a key that still works', async () => {
    const stripe = new FakeStripe();
    const api = new Machine(stripe);
    stripe.realNow = T0 + 5 * MINUTE;
    await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    stripe.realNow = T0 + 66 * MINUTE;
    const again = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    expect(stripe.lifeLeftSec(again.secret)).toBeGreaterThanOrEqual(30 * 60);
  });

  it('(X2) a tap every minute for 24 hours: every key handed back has at least 30 minutes left, and exactly one key is made per 30-minute bucket (R19)', async () => {
    const stripe = new FakeStripe();
    const api = new Machine(stripe);
    let worst = Number.POSITIVE_INFINITY;
    for (let m = 0; m < 24 * 60; m += 1) {
      stripe.realNow = T0 + m * MINUTE;
      const { secret } = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
      worst = Math.min(worst, stripe.lifeLeftSec(secret));
    }
    expect(worst).toBeGreaterThanOrEqual(30 * 60);
    expect(stripe.minted).toBe(48);
  });

  it.each([
    ['4 minutes behind', -4 * MINUTE],
    ['4 minutes ahead', 4 * MINUTE],
    ['20 seconds behind', -20_000],
  ])(
    '(X3) two machines, one clock %s: taps alternate between them for 6 hours; every key handed back has at least 30 minutes minus the skew left',
    async (_label, skew) => {
      const stripe = new FakeStripe();
      const a = new Machine(stripe);
      const b = new Machine(stripe);
      b.skewMs = skew;
      let worst = Number.POSITIVE_INFINITY;
      for (let m = 0; m < 6 * 60; m += 1) {
        stripe.realNow = T0 + 7 * MINUTE + m * MINUTE;
        const api = m % 2 === 0 ? a : b;
        const { secret } = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
        worst = Math.min(worst, stripe.lifeLeftSec(secret));
      }
      expect(worst).toBeGreaterThanOrEqual((30 * MINUTE - Math.abs(skew)) / 1000);
      // At most one extra key per bucket boundary, never a key per tap.
      expect(stripe.minted).toBeLessThanOrEqual(2 * 12 + 1);
    },
  );

  it('(X4) a clock that jumps back 25 minutes still never hands back an expired key (age stays under 30 minutes plus the jump)', async () => {
    const stripe = new FakeStripe();
    const api = new Machine(stripe);
    stripe.realNow = T0 + 1 * MINUTE;
    await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    // Real time 54 minutes on; the clock jumped back 25 minutes, so it reads
    // the first bucket and Stripe replays the first key.
    stripe.realNow = T0 + 54 * MINUTE;
    api.skewMs = -25 * MINUTE;
    const replayed = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    expect(stripe.minted).toBe(1);
    expect(stripe.lifeLeftSec(replayed.secret)).toBeGreaterThan(0);
  });

  it('(X5) two retries one second apart that straddle a bucket boundary: two different keys, both live for about an hour', async () => {
    const stripe = new FakeStripe();
    const api = new Machine(stripe);
    stripe.realNow = T0 + BUCKET_MS - 500;
    const first = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    stripe.realNow = T0 + BUCKET_MS + 500;
    const second = await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    expect(second.secret).not.toBe(first.secret);
    expect(stripe.minted).toBe(2);
    expect(stripe.lifeLeftSec(first.secret)).toBeGreaterThanOrEqual(3599);
    expect(stripe.lifeLeftSec(second.secret)).toBeGreaterThanOrEqual(3599);
  });

  it('(X6a) the sent key is exactly <caller key>-t<floor(clock / 30 minutes)>', async () => {
    for (const at of [T0, T0 + BUCKET_MS - 1, T0 + BUCKET_MS, T0 + 7 * HOUR + 13 * MINUTE]) {
      const sent = await keySentAt(at, SUB_CALLER_KEY);
      expect(sent).toBe(`${SUB_CALLER_KEY}-t${Math.floor(at / BUCKET_MS)}`);
    }
  });

  it("(X6b) the longest real caller key plus the suffix stays inside Stripe's 255 characters, today, after the 2027-01-15 digit rollover and at the last date JavaScript can hold", async () => {
    expect(LONGEST_REAL_CALLER_KEY).toHaveLength(99);
    const today = await keySentAt(T0, LONGEST_REAL_CALLER_KEY);
    expect(today).toHaveLength(99 + 8);
    const rollover = Date.UTC(2027, 0, 15, 8, 0, 0);
    const before = await keySentAt(rollover - 1, LONGEST_REAL_CALLER_KEY);
    const after = await keySentAt(rollover, LONGEST_REAL_CALLER_KEY);
    expect(before.endsWith('-t999999')).toBe(true);
    expect(after.endsWith('-t1000000')).toBe(true);
    expect(after).toHaveLength(99 + 9);
    const last = await keySentAt(8.64e15, LONGEST_REAL_CALLER_KEY);
    expect(last.length).toBeLessThanOrEqual(255);
  });

  it('(X6c) caller keys that already end in -t<digits>: no two different (caller key, bucket) pairs send the same key, across adjacent buckets and the digit rollover', async () => {
    const rollover = Date.UTC(2027, 0, 15, 8, 0, 0);
    const b = Math.floor(T0 / BUCKET_MS);
    const callers = [
      'k',
      `k-t${b}`,
      `k-t${b}-t${b}`,
      `k-t${b + 1}`,
      `k-t${b}`.slice(0, -1),
      'k-t999999',
      'k-t1',
    ];
    const times = [T0, T0 + BUCKET_MS, T0 + 2 * BUCKET_MS, rollover - 1, rollover];
    const seen = new Map<string, string>();
    for (const c of callers) {
      for (const t of times) {
        const sent = await keySentAt(t, c);
        const pair = `${c} @ ${Math.floor(t / BUCKET_MS)}`;
        expect(seen.get(sent) ?? pair).toBe(pair);
        seen.set(sent, pair);
      }
    }
    expect(seen.size).toBe(callers.length * times.length);
  });

  it('(X7) R19 comes first: an empty caller key with no Stripe secret set throws the R19 error, not the missing-secret error, reads no clock and sends nothing', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const stripe = new FakeStripe();
    const api = new Machine(stripe);
    await expect(api.createEphemeralKey('cus_ls1317', '')).rejects.toThrow(
      'createEphemeralKey requires an idempotencyKey (R19)',
    );
    expect(api.clockReads).toBe(0);
    expect(stripe.sentKeys).toHaveLength(0);
  });

  it('(X8) the instance Nest builds (no constructor arguments, no override) reads Date.now at call time', async () => {
    const mod = await Test.createTestingModule({ providers: [StripeConnectApiService] }).compile();
    const api = mod.get(StripeConnectApiService);
    expect(StripeConnectApiService.length).toBe(0);
    const sent: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      sent.push(((init?.headers ?? {}) as Record<string, string>)['Idempotency-Key']);
      return new Response(JSON.stringify({ secret: 'ek_test_ls_nest' }), { status: 200 });
    });
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValue(T0 + 5 * MINUTE);
    await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    now.mockReturnValue(T0 + 66 * MINUTE);
    await api.createEphemeralKey('cus_ls1317', SUB_CALLER_KEY);
    expect(sent).toEqual([
      `${SUB_CALLER_KEY}-t${Math.floor((T0 + 5 * MINUTE) / BUCKET_MS)}`,
      `${SUB_CALLER_KEY}-t${Math.floor((T0 + 66 * MINUTE) / BUCKET_MS)}`,
    ]);
    await mod.close();
  });
});
