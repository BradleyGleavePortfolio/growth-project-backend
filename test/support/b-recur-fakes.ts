// B-RECUR — in-memory doubles for the native subscription checkout specs.
// A small Prisma double with the where-operators the checkout uses
// ({ not }, { in }, { startsWith }, { gt }, { lt }, { lte }, AND, OR, NOT), a serializing
// $transaction (models the per-(client, coach) advisory lock), and a
// Stripe double that records every write so specs can prove "no duplicate
// Stripe objects".
//
// B-RECUR-3 (B-654-5): the Stripe double now models Stripe's idempotency
// contract fully: the same key with the SAME parameters returns the first
// object; the same key with DIFFERENT parameters is rejected with a 400
// `idempotency_error` (https://docs.stripe.com/api/idempotent_requests).
import { StripeConnectApiError } from '../../src/connect/stripe-connect-api.service';

type Row = Record<string, any>;
type Test = (actual: any) => boolean;

// PACKAGE-PAY-GUARD-BE fix round 2 (LS-1310-2 C1, LO-1310-2 C1): a where is read as Prisma 6.19.3
// reads it on PostgreSQL (seen in its query log, and pinned against the database by "the test
// fake reads a where as Prisma does" in test/checkout-settlement.live.spec.ts):
// - an undefined filter value is left out: `{ a: undefined }` and `{ a: { not: undefined } }`
//   filter nothing, and every operator left in a field filter must hold;
// - a where inside AND, OR or NOT that is left with no condition drops out of its list, and a list
//   left with no member filters nothing there. So `OR: [{ a: { not: undefined } }, B]` is B alone,
//   never "every row";
// - at the top of the where, an OR left with no member matches nothing (1=0).
// Not modelled (as before): NULL in a comparison (`{ not: 'x' }` skips a NULL row on PostgreSQL)
// and operators not listed below (they match nothing).

/** One operator of a field filter, or undefined when Prisma leaves it out. */
function operatorTest(op: string, value: any): Test | undefined {
  if (value === undefined) return undefined;
  switch (op) {
    case 'not':
      if (value === null) return (actual) => actual !== null && actual !== undefined;
      if (typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value)) {
        const inner = fieldTest(value);
        return inner && ((actual) => !inner(actual));
      }
      return (actual) => actual !== value;
    case 'in':
      return (actual) => value.includes(actual);
    case 'startsWith':
      return (actual) => typeof actual === 'string' && actual.startsWith(value);
    case 'gt':
      return (actual) => actual != null && actual > value;
    case 'lte':
      return (actual) => actual != null && actual <= value;
    case 'lt':
      return (actual) => actual != null && actual < value;
    default:
      return () => false;
  }
}

/** One field's filter, or undefined when Prisma sends no condition for it. */
function fieldTest(cond: any): Test | undefined {
  if (cond === undefined) return undefined;
  if (cond === null) return (actual) => actual === null || actual === undefined;
  if (cond instanceof Date) {
    return (actual) => actual instanceof Date && actual.getTime() === cond.getTime();
  }
  if (typeof cond !== 'object' || Array.isArray(cond)) return (actual) => actual === cond;
  const tests = Object.entries(cond)
    .map(([op, value]) => operatorTest(op, value))
    .filter((t): t is Test => t !== undefined);
  return tests.length === 0 ? undefined : (actual) => tests.every((t) => t(actual));
}

/** A where, or undefined when Prisma sends no condition for it. */
function whereTest(where: any, top: boolean): ((row: Row) => boolean) | undefined {
  const tests: Array<(row: Row) => boolean> = [];
  for (const [key, value] of Object.entries(where ?? {})) {
    if (value === undefined) continue;
    // PAY-ONCE-BE: a purchase's activation row (one to one) is read through its own where. A purchase
    // without that row never matches one.
    if (key === 'fanout' && value !== null) {
      const related = whereTest(value, true);
      tests.push((row) => row.fanout != null && (related === undefined || related(row.fanout)));
      continue;
    }
    if (key !== 'AND' && key !== 'OR' && key !== 'NOT') {
      const field = fieldTest(value);
      if (field) tests.push((row) => field(row[key]));
      continue;
    }
    if (key === 'OR' && !Array.isArray(value)) throw new Error('Prisma: OR takes a list');
    const members = (Array.isArray(value) ? value : [value])
      .map((member) => whereTest(member, false))
      .filter((t): t is (row: Row) => boolean => t !== undefined);
    if (members.length === 0) {
      if (top && key === 'OR') tests.push(() => false);
    } else if (key === 'AND') {
      tests.push((row) => members.every((t) => t(row)));
    } else if (key === 'OR') {
      tests.push((row) => members.some((t) => t(row)));
    } else {
      tests.push((row) => !members.some((t) => t(row)));
    }
  }
  return tests.length === 0 ? undefined : (row) => tests.every((t) => t(row));
}

export function matchWhere(row: Row, where: Row = {}): boolean {
  const test = whereTest(where, true);
  return test === undefined || test(row);
}

// FIX-1320-2 (LS-1320-2 N1): a findMany or findFirst orderBy is read as PostgreSQL orders the rows,
// so a spec reads what the database reads. Before, only an object `{ created_at: 'desc' }` was
// ordered and any other orderBy (a list, another field, 'asc') came back as inserted.
// - An object or a list of objects, each `{ field: 'asc' | 'desc' }` or
//   `{ field: { sort, nulls } }`: the rows are ordered by each key in turn, so a later key breaks
//   the ties of the ones before it (the tie-break the code gives).
// - NULL sorts last ascending and first descending (PostgreSQL's default), unless `nulls` says.
// - Rows equal on every key keep their insertion order: PostgreSQL promises no order there, and a
//   spec must not depend on one.
// - `take` (findMany) and the first row (findFirst) are taken after the order.
type OrderKey = { field: string; desc: boolean; nullsFirst: boolean };

function orderKeys(orderBy?: Row | Row[]): OrderKey[] {
  return [orderBy ?? []].flat().flatMap((item: Row) =>
    Object.entries(item)
      .filter(([, how]) => how !== undefined)
      .map(([field, how]) => {
        const sort = typeof how === 'string' ? how : how.sort;
        const desc = sort === 'desc';
        const nulls = typeof how === 'object' && how.nulls ? how.nulls : desc ? 'first' : 'last';
        return { field, desc, nullsFirst: nulls === 'first' };
      }),
  );
}

const sortValue = (v: any) => (v instanceof Date ? v.getTime() : v);

function compareRows(a: Row, b: Row, keys: OrderKey[]): number {
  for (const { field, desc, nullsFirst } of keys) {
    const aNull = a[field] === null || a[field] === undefined;
    const bNull = b[field] === null || b[field] === undefined;
    if (aNull || bNull) {
      if (aNull && bNull) continue;
      return aNull === nullsFirst ? -1 : 1;
    }
    const x = sortValue(a[field]);
    const y = sortValue(b[field]);
    if (x === y) continue;
    const up = x < y ? -1 : 1;
    return desc ? -up : up;
  }
  return 0;
}

// Prisma refuses a findUnique whose unique fields are all undefined.
const PURCHASE_UNIQUE = [
  'id',
  'stripe_checkout_session_id',
  'stripe_subscription_id',
  'idempotency_key',
  'contract_envelope_id',
];

function uniqueViolation(): Error {
  const err: any = new Error('Unique constraint failed');
  err.code = 'P2002';
  return err;
}

export function makeFakePrisma() {
  const users: Row[] = [];
  const packages: Row[] = [];
  const purchases: Row[] = [];
  const accounts: Row[] = [];
  const customers: Row[] = [];
  let seq = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const order = (rows: Row[], orderBy?: Row | Row[]) => {
    const keys = orderKeys(orderBy);
    return keys.length === 0 ? rows : [...rows].sort((a, b) => compareRows(a, b, keys));
  };
  const prisma: any = {
    _users: users,
    _packages: packages,
    _purchases: purchases,
    _accounts: accounts,
    _customers: customers,
    _locks: [] as string[],
    $executeRaw: jest.fn(async (_s: TemplateStringsArray, ...vals: any[]) => {
      prisma._locks.push(String(vals[1]));
      return 1;
    }),
    $queryRaw: jest.fn(async () => []),
    // Serialized like a Postgres advisory xact lock: one callback at a time.
    $transaction: jest.fn(async (cb: (tx: any) => Promise<unknown>) => {
      const run = chain.then(() => cb(prisma));
      // The next callback waits for this one to settle, whatever its outcome.
      chain = run.then(
        () => 'settled',
        () => 'settled',
      );
      return run;
    }),
    user: {
      findUnique: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
    },
    coachPackage: {
      findUnique: jest.fn(
        async ({ where }: any) => packages.find((p) => p.id === where.id) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) => packages.filter((p) => matchWhere(p, where))),
    },
    connectAccount: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          accounts.find((a) => a.coach_user_id === where.coach_user_id) ?? null,
      ),
    },
    connectCustomer: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          customers.find((c) => c.client_user_id === where.client_user_id) ?? null,
      ),
    },
    // PAY-ONCE-2-BE: no web payment waits for its account step. A spec with one sets its own.
    guestCheckout: { findFirst: jest.fn(async () => null) },
    clientPurchase: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (!PURCHASE_UNIQUE.some((k) => where?.[k] !== undefined)) {
          throw new Error('Prisma: findUnique needs at least one unique field');
        }
        const row = purchases.find((p) => matchWhere(p, where));
        return row ? { ...row } : null;
      }),
      findFirst: jest.fn(async ({ where, orderBy }: any) => {
        const row = order(
          purchases.filter((p) => matchWhere(p, where)),
          orderBy,
        )[0];
        return row ? { ...row } : null;
      }),
      findMany: jest.fn(async ({ where, orderBy, take }: any) =>
        order(
          purchases.filter((p) => matchWhere(p, where)),
          orderBy,
        )
          .slice(0, take ?? undefined)
          .map((r) => ({ ...r })),
      ),
      create: jest.fn(async ({ data }: any) => {
        if (purchases.some((p) => p.idempotency_key === data.idempotency_key))
          throw uniqueViolation();
        if (
          purchases.some((p) => p.stripe_checkout_session_id === data.stripe_checkout_session_id)
        ) {
          throw uniqueViolation();
        }
        seq += 1;
        const row = {
          id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
          stripe_subscription_id: null,
          stripe_payment_intent_id: null,
          stripe_client_secret: null,
          stripe_ephemeral_key: null,
          current_period_end: null,
          cancel_at_period_end: false,
          canceled_at: null,
          access_expires_at: null,
          trial_days: null,
          trial_started_at: null,
          checkout_terms: null,
          last_error: null,
          created_at: new Date(Date.now() + seq),
          updated_at: new Date(),
          ...data,
        };
        purchases.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = purchases.find((p) => p.id === where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, data, { updated_at: new Date() });
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = purchases.filter((p) => matchWhere(p, where));
        rows.forEach((r) => Object.assign(r, data, { updated_at: new Date() }));
        return { count: rows.length };
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        let count = 0;
        for (let i = purchases.length - 1; i >= 0; i -= 1) {
          if (matchWhere(purchases[i], where)) {
            purchases.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
  return prisma;
}

export interface FakeSub {
  id: string;
  status: string;
  customer?: string;
  metadata?: Record<string, string>;
  created?: number;
  current_period_end: number;
  cancel_at_period_end?: boolean;
  default_payment_method: string | null;
  items: { data: Array<{ price: { id: string } }> };
  latest_invoice: any;
  pending_setup_intent: any;
}

/** Stripe double: Idempotency-Key collapses like Stripe (same key -> same object). */
export function makeFakeStripe() {
  const subsByKey = new Map<string, FakeSub>();
  // Parameters of the first request per Idempotency-Key (Stripe compares).
  const paramsByKey = new Map<string, string>();
  const fingerprint = (args: Record<string, unknown>) =>
    JSON.stringify(
      Object.keys(args)
        .filter((k) => k !== 'idempotencyKey' && args[k] !== undefined)
        .sort()
        .map((k) => [k, args[k]]),
    );
  const subs = new Map<string, FakeSub>();
  // SetupIntents by id. A trial subscription's pending_setup_intent is the
  // SAME object while pending; `_saveTrialCard` models Stripe after the
  // client saves a card: SetupIntent succeeded, the subscription's
  // pending_setup_intent null, and NO default_payment_method (Stripe does
  // not promise one for a $0 trial).
  const setups = new Map<string, any>();
  let n = 0;
  const stripe: any = {
    _subs: subs,
    _setups: setups,
    _saveTrialCard: (subId: string, pm = 'pm_card') => {
      const sub = subs.get(subId);
      if (!sub) throw new Error('no such subscription');
      const si = setups.get(`seti_${subId.slice(4)}`);
      if (si) Object.assign(si, { status: 'succeeded', payment_method: pm });
      sub.pending_setup_intent = null;
    },
    createSubscription: jest.fn(async (args: any) => {
      const seen = paramsByKey.get(args.idempotencyKey);
      if (seen !== undefined && seen !== fingerprint(args)) {
        throw new StripeConnectApiError(
          'Keys for idempotent requests can only be used with the same parameters they were first used with.',
          400,
          null,
          'idempotency_error',
        );
      }
      const hit = subsByKey.get(args.idempotencyKey);
      if (hit) return hit;
      paramsByKey.set(args.idempotencyKey, fingerprint(args));
      n += 1;
      const trial = (args.trialPeriodDays ?? 0) > 0;
      const sub: FakeSub = {
        id: `sub_${n}`,
        status: trial ? 'trialing' : 'incomplete',
        customer: args.customer,
        metadata: { ...(args.metadata ?? {}) },
        created: Math.floor(Date.now() / 1000),
        current_period_end:
          Math.floor(Date.now() / 1000) + (trial ? args.trialPeriodDays : 30) * 86400,
        // B-679-8 (Opus) — like createSubscription: a trial ends at trial_end
        // unless the saved-card attach lifts it.
        cancel_at_period_end: trial,
        default_payment_method: null,
        items: { data: [{ price: { id: args.recurringPriceId } }] },
        latest_invoice: {
          id: `in_${n}`,
          // Unknown unless a spec sets it (the reuse check skips a missing amount).
          amount_due: undefined,
          payment_intent: trial
            ? null
            : {
                id: `pi_${n}`,
                client_secret: `pi_${n}_secret_x`,
                status: 'requires_payment_method',
              },
        },
        pending_setup_intent: trial
          ? {
              id: `seti_${n}`,
              client_secret: `seti_${n}_secret_x`,
              status: 'requires_payment_method',
            }
          : null,
      };
      subsByKey.set(args.idempotencyKey, sub);
      subs.set(sub.id, sub);
      const pending = sub.pending_setup_intent;
      if (pending && typeof pending === 'object') setups.set(pending.id, pending);
      return sub;
    }),
    retrieveSubscriptionForCheckout: jest.fn(async (id: string) => {
      const sub = subs.get(id);
      if (!sub) throw new Error('no such subscription');
      return sub;
    }),
    // Newest first, 100 per page like Stripe; `createdGte` bounds by `created`.
    listSubscriptionsForCustomer: jest.fn(
      async (customer: string, opts?: { createdGte?: number }) => {
        const all = [...subs.values()]
          .filter((s) => s.customer === customer)
          .filter((s) => opts?.createdGte === undefined || (s.created ?? 0) >= opts.createdGte)
          .reverse();
        return { data: all.slice(0, 100), has_more: all.length > 100 };
      },
    ),
    // C-679-1 — Stripe voids only an open invoice (never a paid one); voiding
    // the first invoice ends an incomplete subscription (incomplete_expired).
    voidInvoice: jest.fn(async (invoiceId: string) => {
      const sub = [...subs.values()].find(
        (s) => s.latest_invoice && s.latest_invoice.id === invoiceId,
      );
      const inv = sub?.latest_invoice;
      const pi = inv && typeof inv.payment_intent === 'object' ? inv.payment_intent : null;
      if (!sub || !inv || inv.status === 'paid' || pi?.status === 'succeeded') {
        throw new StripeConnectApiError(
          'This invoice can no longer be voided.',
          400,
          null,
          'invalid_request_error',
        );
      }
      inv.status = 'void';
      if (sub.status === 'incomplete') sub.status = 'incomplete_expired';
      return { id: invoiceId, status: 'void' };
    }),
    // C-679-1 — Stripe cancels a SetupIntent only before it succeeded.
    cancelSetupIntent: jest.fn(async (id: string) => {
      const si = setups.get(id);
      if (!si || si.status === 'succeeded' || si.status === 'processing') {
        throw new StripeConnectApiError(
          'This SetupIntent can no longer be canceled.',
          400,
          'setup_intent_unexpected_state',
          'invalid_request_error',
        );
      }
      si.status = 'canceled';
      return si;
    }),
    retrieveSetupIntent: jest.fn(async (id: string) => {
      const si = setups.get(id);
      if (!si) throw new Error('no such setup intent');
      return si;
    }),
    createEphemeralKey: jest.fn(async (_c: string, key: string) => ({
      secret: `ek_${key.length}`,
    })),
    cancelSubscription: jest.fn(async (id: string) => {
      const sub = subs.get(id);
      if (sub) sub.status = 'canceled';
      return { id, status: 'canceled' };
    }),
    resumeSubscription: jest.fn(async (args: any) => ({
      id: args.subscriptionId,
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: Math.floor(Date.now() / 1000) + 20 * 86400,
    })),
    // Opus B-678-2 — only the trial-card attach (liftTrialEnd) lifts the end.
    setSubscriptionDefaultPaymentMethod: jest.fn(async (args: any) => {
      const sub = subs.get(args.subscriptionId);
      if (sub) {
        sub.default_payment_method = args.paymentMethodId;
        if (args.liftTrialEnd) sub.cancel_at_period_end = false;
      }
      return sub;
    }),
    // B-679-10 — an attempt's own SetupIntent; the same key returns the same one.
    createSetupIntent: jest.fn(async (args: any) => {
      const id = `seti_own${args.metadata.tgp_purchase_id.slice(-4)}`;
      if (!setups.has(id)) {
        setups.set(id, {
          id,
          client_secret: `${id}_secret_x`,
          status: 'requires_payment_method',
          customer: args.customer,
          metadata: { ...args.metadata },
        });
      }
      return { ...setups.get(id) };
    }),
  };
  return stripe;
}

/** CheckoutService double: only the helpers the subscription service reuses. */
export function makeCheckoutHelpers(prisma: any) {
  return {
    runContractGate: jest.fn(async () => ({})),
    ensureCustomer: jest.fn(async (clientId: string) => {
      const row = prisma._customers.find((c: any) => c.client_user_id === clientId);
      if (row) return row;
      const created = {
        client_user_id: clientId,
        stripe_customer_id: `cus_${clientId.slice(0, 4)}`,
      };
      prisma._customers.push(created);
      return created;
    }),
    ensurePriceForPackage: jest.fn(
      async (pkg: any) => pkg.stripe_price_id ?? `price_one_${pkg.amount_cents}`,
    ),
    ensureRecurringPriceForPackage: jest.fn(
      async (pkg: any) =>
        pkg.recurring_stripe_price_id ?? `price_rec_${pkg.recurring_amount_cents}`,
    ),
  };
}
