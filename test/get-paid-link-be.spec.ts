// GET-PAID-LINK-BE: each tap on Get paid opens a fresh Stripe page.
//
// The Idempotency-Key of the Stripe set-up link carried a five-minute time
// bucket, so a second ask inside the window got Stripe's saved first answer:
// the same link, used up when the coach had already opened it. Every ask now
// has a key of its own.
//
// The three ways to ask (doors) all end in ConnectService.createOnboardingLink:
//   - POST /coach/connect/onboarding-link (Get paid on the phone);
//   - POST /v1/connect/accounts/onboarding-link (the older route);
//   - TalentConnectAdapter (the marketplace; no route calls it yet).
//
// Nothing here reaches Stripe. The real StripeConnectApiService runs on a fake
// fetch that answers the way Stripe's documents describe: a repeated
// Idempotency-Key gets the saved first answer, and a link opens once, within a
// few minutes, or sends the person to refresh_url.
import 'reflect-metadata';
import { HttpException, Logger } from '@nestjs/common';
import { CoachConnectController } from '../src/coach-connect/coach-connect.controller';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { ConnectController } from '../src/connect/connect.controller';
import { ConnectModuleState } from '../src/connect/connect.module-state';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { TalentConnectAdapter } from '../src/talent-marketplace/connect-adapter.service';

type Row = Record<string, unknown>;
type Link = { url: string; expires_at: string | number };

const COACH = '33333333-3333-4333-8333-333333333333';
const OTHER_COACH = '44444444-4444-4444-8444-444444444444';
const LIVE = 'acct_1LiveAccount';
const OTHER = 'acct_1OtherCoachAccount';
const OLD = 'acct_1OldClosedAccount';
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const LINK_KEY = (coach: string, account: string) =>
  new RegExp(`^account_link:${coach}:${account}:${UUID_V4}$`);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** How long a link lives, as in the example answer in Stripe's API reference. */
const LINK_LIFE = 5 * MINUTE;
/** The first moment of a five-minute clock window. */
const WINDOW_START = Math.floor(Date.parse('2026-12-22T09:00:00Z') / LINK_LIFE) * LINK_LIFE;

let now = WINDOW_START;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Stripe over HTTP, as its documents describe it. */
class FakeStripe extends StripeConnectApiService {
  readonly sent: Array<{ path: string; key: string; form: Record<string, string> }> = [];
  readonly accounts: string[] = [];
  /** Lose the answer of the next link request: Stripe did the work, nobody heard. */
  loseNextLinkAnswer = false;
  private readonly answers = new Map<string, { status: number; body: unknown }>();
  private readonly links = new Map<string, { expiresAt: number; visited: boolean }>();

  override requireSecret(): string {
    return 'test-secret';
  }

  protected override fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/v1/, '');
    const headers = new Headers(init?.headers);
    const key = headers.get('Idempotency-Key') ?? '';
    const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    this.sent.push({ path, key, form });
    const answer = this.answers.get(key) ?? this.execute(path, form);
    this.answers.set(key, answer);
    if (path === '/account_links' && this.loseNextLinkAnswer) {
      this.loseNextLinkAnswer = false;
      throw Object.assign(new Error('aborted by the test fake'), { name: 'AbortError' });
    }
    return json(answer.status, answer.body);
  };

  private execute(path: string, form: Record<string, string>): { status: number; body: unknown } {
    if (path === '/accounts') {
      const id = `acct_1Made${this.accounts.length + 1}`;
      this.accounts.push(id);
      return { status: 200, body: { id, country: 'US', default_currency: 'usd' } };
    }
    if (path === '/account_links') {
      const url = `https://connect.stripe.com/setup/e/${form.account}/${this.links.size + 1}`;
      this.links.set(url, { expiresAt: now + LINK_LIFE, visited: false });
      return {
        status: 200,
        body: {
          object: 'account_link',
          url,
          created: Math.floor(now / SECOND),
          expires_at: Math.floor((now + LINK_LIFE) / SECOND),
        },
      };
    }
    throw new Error(`the test fake has no ${path}`);
  }

  /** A person opens the link: Stripe's page once, in time; else the refresh address. */
  open(url: string): 'page' | 'refresh' {
    const link = this.links.get(url);
    if (!link || link.visited || now >= link.expiresAt) return 'refresh';
    link.visited = true;
    return 'page';
  }

  linkRequests() {
    return this.sent.filter((r) => r.path === '/account_links');
  }
  linkKeys() {
    return this.linkRequests().map((r) => r.key);
  }
}

function accountRow(over: Row = {}): Row {
  return {
    id: 'ca-1',
    coach_user_id: COACH,
    stripe_account_id: LIVE,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    requirements_due: null,
    disabled_reason: null,
    deauthorized_at: null,
    ...over,
  };
}

const isNotNull = (v: unknown) =>
  typeof v === 'object' && v !== null && 'not' in v && v.not === null;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => (isNotNull(v) ? row[k] != null : row[k] === v));

/** In-memory ConnectAccount rows, unique per coach and per account as in the schema. */
function makePrisma(rows: Row[]) {
  return {
    user: { findUnique: jest.fn(async () => ({ email: null })) },
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const row = rows.find((r) => matches(r, where));
        return row ? { ...row } : null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const taken = rows.some(
          (r) =>
            r.coach_user_id === data.coach_user_id ||
            r.stripe_account_id === data.stripe_account_id,
        );
        if (taken) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        const row = accountRow({ id: `ca-${rows.length + 1}`, ...data });
        rows.push(row);
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      }),
    },
  };
}

function world(rows: Row[] = [accountRow()]) {
  const prisma = makePrisma(rows);
  const stripe = new FakeStripe();
  const state = Object.assign(new ConnectModuleState(), { ready: true });
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, stripe]);
  const coachConnect: CoachConnectService = Reflect.construct(CoachConnectService, [
    prisma,
    connect,
    stripe,
    state,
    {},
    {},
  ]);
  const getPaid = new CoachConnectController(coachConnect);
  const older = new ConnectController(state, connect);
  const marketplace = new TalentConnectAdapter(coachConnect);
  const as = (id: string) => ({ user: { id } }) as Parameters<typeof older.onboardingLink>[0];
  const doors = {
    getPaid: (coach = COACH): Promise<Link> => getPaid.onboardingLink(as(coach), {}),
    older: (coach = COACH): Promise<Link> => older.onboardingLink(as(coach)),
    marketplace: (coach = COACH): Promise<Link> => marketplace.createOnboardingLink(coach),
  };
  return { rows, prisma, stripe, doors };
}

const DOORS = [
  ['Get paid (POST /coach/connect/onboarding-link)', 'getPaid'],
  ['the older route (POST /v1/connect/accounts/onboarding-link)', 'older'],
  ['the marketplace adapter', 'marketplace'],
] as const;

const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.FLY_APP_NAME = 'tgp-get-paid-link-test';
  now = WINDOW_START;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  jest.restoreAllMocks();
});

describe('GET-PAID-LINK-BE every ask gets its own Stripe link', () => {
  it.each(DOORS)(
    'k1: %s, two asks in the same second: two keys, two links, the same request otherwise',
    async (_name, door) => {
      const { stripe, doors } = world();

      const first = await doors[door]();
      const second = await doors[door]();

      expect(second.url).not.toBe(first.url);
      expect(stripe.linkRequests()).toHaveLength(2);
      const [a, b] = stripe.linkRequests();
      expect(b.key).not.toBe(a.key);
      expect(a.key).toMatch(LINK_KEY(COACH, LIVE));
      expect(b.key).toMatch(LINK_KEY(COACH, LIVE));
      // Same account, addresses and type both times, as Stripe asks for.
      const base = 'https://tgp-get-paid-link-test.fly.dev/api/v1/connect/onboarding';
      expect(a.form).toEqual({
        account: LIVE,
        refresh_url: `${base}/refresh`,
        return_url: `${base}/return`,
        type: 'account_onboarding',
      });
      expect(b.form).toEqual(a.form);
    },
  );

  it.each(DOORS)(
    'k2: %s, a coach who opened the page and closed it gets a page that opens on every next tap in the same five minutes',
    async (_name, door) => {
      const { stripe, doors } = world();

      const seen: string[] = [];
      for (let tap = 0; tap < 3; tap++) {
        now = WINDOW_START + tap * MINUTE;
        seen.push(stripe.open((await doors[door]()).url));
      }

      expect(seen).toEqual(['page', 'page', 'page']);
      expect(new Set(stripe.linkKeys()).size).toBe(3);
    },
  );

  it.each(DOORS)(
    'k3: %s, an ask in the next five-minute window has a new key too',
    async (_name, door) => {
      const { stripe, doors } = world();

      now = WINDOW_START + LINK_LIFE - SECOND;
      const first = await doors[door]();
      now = WINDOW_START + LINK_LIFE + SECOND;
      const second = await doors[door]();

      expect(new Set(stripe.linkKeys()).size).toBe(2);
      expect(second.url).not.toBe(first.url);
      expect(stripe.open(second.url)).toBe('page');
    },
  );

  it('k4: a link asked for late in a window has its whole life left', async () => {
    const { doors } = world();

    await doors.getPaid();
    now = WINDOW_START + 4 * MINUTE + 50 * SECOND;
    const late = await doors.getPaid();

    expect(late.expires_at).toBe(new Date(now + LINK_LIFE).toISOString());
  });

  it('k5: a link left for ten minutes has expired, and the next tap opens a page', async () => {
    const { stripe, doors } = world();

    const first = await doors.getPaid();
    now += 10 * MINUTE;
    expect(stripe.open(first.url)).toBe('refresh');

    expect(stripe.open((await doors.getPaid()).url)).toBe('page');
  });

  it('k6: many asks at the same moment never share a key, and a key fits the 255 characters Stripe allows', async () => {
    const { stripe, doors } = world();

    const links = await Promise.all(Array.from({ length: 25 }, () => doors.getPaid()));

    const keys = stripe.linkKeys();
    expect(new Set(keys).size).toBe(25);
    expect(new Set(links.map((l) => l.url)).size).toBe(25);
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(255);
  });

  it('k7: two coaches asking at the same moment each get a link for their own account', async () => {
    const { stripe, doors } = world([
      accountRow(),
      accountRow({ id: 'ca-2', coach_user_id: OTHER_COACH, stripe_account_id: OTHER }),
    ]);

    await Promise.all([doors.getPaid(COACH), doors.getPaid(OTHER_COACH)]);

    expect(stripe.linkRequests().map((r) => [r.form.account, r.key])).toEqual([
      [LIVE, expect.stringMatching(LINK_KEY(COACH, LIVE))],
      [OTHER, expect.stringMatching(LINK_KEY(OTHER_COACH, OTHER))],
    ]);
  });
});

describe('GET-PAID-LINK-BE a lost answer', () => {
  it('k8: one ask is one request to Stripe; a lost answer is a 503, and the next tap has its own key and opens', async () => {
    const { stripe, doors } = world();
    stripe.loseNextLinkAnswer = true;

    const lost = await doors.getPaid().then(
      () => null,
      (e: unknown) => e,
    );

    expect(lost).toBeInstanceOf(HttpException);
    expect(lost).toMatchObject({
      status: 503,
      response: { error: 'STRIPE_CONNECT_ERROR', stripeCode: 'request_timeout' },
    });
    expect(stripe.linkRequests()).toHaveLength(1);

    const next = await doors.getPaid();
    expect(stripe.linkRequests()).toHaveLength(2);
    expect(new Set(stripe.linkKeys()).size).toBe(2);
    expect(stripe.open(next.url)).toBe('page');
  });

  it('k9: the Stripe client sends the key it is given, so a repeat of one request stays that request', async () => {
    const { stripe } = world();
    const request = {
      account: LIVE,
      refreshUrl: 'https://app.example.org/refresh',
      returnUrl: 'https://app.example.org/return',
      idempotencyKey: 'one-ask',
    };
    stripe.loseNextLinkAnswer = true;

    await expect(stripe.createAccountLink(request)).rejects.toMatchObject({ httpStatus: 503 });
    const link = await stripe.createAccountLink(request);

    expect(stripe.linkKeys()).toEqual(['one-ask', 'one-ask']);
    // Stripe's saved first answer: the first link, still unopened.
    expect(link.url).toBe(`https://connect.stripe.com/setup/e/${LIVE}/1`);
  });
});

describe('GET-PAID-LINK-BE the account stays as it was', () => {
  it('k10: no account yet, two asks one after the other: one account, one row, two links for it', async () => {
    const { rows, stripe, doors } = world([]);

    const first = await doors.getPaid();
    const second = await doors.getPaid();

    expect(stripe.accounts).toEqual(['acct_1Made1']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ coach_user_id: COACH, stripe_account_id: 'acct_1Made1' });
    expect(stripe.linkRequests().map((r) => r.form.account)).toEqual([
      'acct_1Made1',
      'acct_1Made1',
    ]);
    expect(second.url).not.toBe(first.url);
  });

  it("k11: no account yet, two asks together: Stripe makes one account, under the coach's own fixed key, and one row is saved", async () => {
    const { rows, stripe, doors } = world([]);

    const asks = await Promise.allSettled([doors.getPaid(), doors.getPaid()]);

    expect(asks.some((a) => a.status === 'fulfilled')).toBe(true);
    expect(stripe.accounts).toEqual(['acct_1Made1']);
    expect(rows).toHaveLength(1);
    const accountKeys = stripe.sent.filter((r) => r.path === '/accounts').map((r) => r.key);
    expect(new Set(accountKeys)).toEqual(new Set([`connect-account-${COACH}`]));
  });

  it.each([
    ['Get paid', 'getPaid'],
    ['the older route', 'older'],
  ] as const)(
    'k12: %s, a disconnected coach: one new account under the key that names the old one, and a new link per ask',
    async (_name, door) => {
      const { rows, stripe, doors } = world([
        accountRow({ stripe_account_id: OLD, deauthorized_at: new Date('2026-12-20T10:00:00Z') }),
      ]);

      const first = await doors[door]();
      const second = await doors[door]();

      expect(stripe.accounts).toEqual(['acct_1Made1']);
      expect(stripe.sent[0]).toMatchObject({
        path: '/accounts',
        key: `connect-account-${COACH}-after-${OLD}`,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ stripe_account_id: 'acct_1Made1', deauthorized_at: null });
      expect(stripe.linkRequests().map((r) => r.form.account)).toEqual([
        'acct_1Made1',
        'acct_1Made1',
      ]);
      expect(second.url).not.toBe(first.url);
    },
  );

  it.each([
    ['Get paid', 'getPaid'],
    ['the older route', 'older'],
  ] as const)(
    'k13: %s without return addresses answers the same 503 and sends nothing to Stripe',
    async (_name, door) => {
      delete process.env.FLY_APP_NAME;
      const { rows, stripe, doors } = world([]);

      const refused = await doors[door]().then(
        () => null,
        (e: unknown) => e,
      );

      expect(refused).toBeInstanceOf(HttpException);
      expect(refused).toMatchObject({
        status: 503,
        response: { error: 'STRIPE_CONNECT_ERROR', stripeCode: 'configuration_missing' },
      });
      expect(stripe.sent).toEqual([]);
      expect(rows).toEqual([]);
    },
  );
});
