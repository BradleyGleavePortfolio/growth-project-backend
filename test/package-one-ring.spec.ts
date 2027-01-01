/**
 * PACKAGE-WORDS-BE, points 14, 15, 16, 21 and 25 on every way a package's message goes out: inline at the
 * purchase, at the dispatcher's tick (a first and a second send) and by a coach's push to those who bought (a first
 * and a second one). The real fan-out, dispatcher, push service, registry and resolver run on one small stand-in for
 * the database; the chat and the notifications only write down what they were asked. Coach Kim sells one piece to
 * Maya and Ana (made up). "pin:" cases are green on main and must stay green; the others are red there.
 */
import { AssignableAssetResolverRegistry } from '../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../src/packages/asset-resolvers/auto-message.resolver';
import { __dripDispatcherConsts, DripDispatcherCron } from '../src/packages/drip-dispatcher.cron';
import { PackagePushService } from '../src/packages/package-push.service';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { stub } from './utils/trial-fakes';

type Row = Record<string, unknown>;
type Args = { where?: Row; data: Row };

/** Equality, null, `in` and whose purchase it is; every other condition holds (each case writes only rows that are due). */
const fits = (row: Row, where: Row = {}) =>
  Object.entries(where).every(([key, want]) => {
    const who = key === 'client_purchase' && (want as Row).client_user_id;
    if (who) return row.client_purchase_id === `buy-${who}`;
    if (typeof want === 'string' || want === null) return row[key] === want;
    const list = (want as { in?: unknown[] }).in;
    return !Array.isArray(list) || list.includes(row[key]);
  });

function world(piece: Row = {}) {
  const people: Record<string, string> = { maya: 'Maya Lopez', ana: 'Ana Ruiz' };
  const base = { asset_type: 'auto_message', asset_id: 'message', display_title: null, ...piece };
  const content: Row = {
    ...{ asset_revision_id: null, cadence_kind: 'immediate', cadence_payload: {} },
    ...{ display_caption: 'Hi {first_name}.', ...base },
  };
  const purchases = Object.keys(people).map((who) => ({
    ...{ id: `buy-${who}`, client_user_id: who, coach_user_id: 'kim', package_id: 'pkg' },
    ...{ status: 'paid', entitlement_active: true, created_at: new Date() },
  }));
  const rows: Row[] = [];
  const add = (data: Row) =>
    rows.push({
      ...{ ...content, id: `row-${rows.length + 1}`, content_id: 'piece', push_seq: 0 },
      ...{ status: 'pending', fire_at: new Date(), attempt_count: 0, materialised_ref: null },
      ...{ alert_dispatched_at: null, created_at: new Date(), ...data },
    });
  const none = async () => ({ count: 0 });
  const set = async ({ where, data }: Args) => {
    const hit = rows.filter((r) => fits(r, where));
    for (const r of hit) Object.assign(r, data);
    return { count: hit.length };
  };
  const db = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        ...where,
        name: people[where.id],
        email: '',
      }),
    },
    clientPurchase: {
      findUnique: async ({ where }: Args) => purchases.find((p) => fits(p, where)) ?? null,
      findMany: async () => purchases,
    },
    coachPackageContent: {
      findMany: async () => [{ id: 'piece', ...content }],
      findFirst: async () => ({ id: 'piece', ...content }),
      findUnique: async () => ({ id: 'piece', removed_at: null, ...content }),
    },
    scheduledDrop: {
      findMany: async ({ where }: Args) =>
        rows.filter((r) => fits(r, where)).map((r) => ({ ...r })),
      findUnique: async ({ where }: Args) => ({ ...rows.find((r) => fits(r, where)) }),
      createMany: async ({ data }: { data: Row[] }) => ({ count: data.map(add).length }),
      ...{ update: set, updateMany: set },
    },
    checkIn: { findUnique: async () => null },
    dripResolverMarker: { create: none, createMany: none, update: none },
    purchaseFanout: { upsert: none, update: none },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
  };

  const chat: Array<{ to: string; body: string; key: unknown; card: unknown }> = [];
  const rings: string[] = [];
  const hooks = { sent: () => undefined as unknown };
  const messaging = {
    sendAsCoach: async (_coach: string, to: string, payload: Row, options: Row) => {
      const { body, client_message_id: key } = payload;
      chat.push({ to, body: String(body), key, card: options.card });
      rings.push(`${to}: message`);
      hooks.sent();
      return { id: `m-${chat.length}` };
    },
  };
  const notifications = {
    createNotification: async (n: Row) => rings.push(`${n.user_id}: ${n.body}`),
    sendPush: async (n: Row) => rings.push(`${n.user_id}: ${n.body}`),
  };
  const scope = { resolve: async () => ({ actingCoachId: 'kim' }), onlyInTx: async () => false };
  const resolver = new AutoMessageAssetResolver(stub(messaging), stub(scope), stub(db));
  const registry = new AssignableAssetResolverRegistry([resolver]);
  const hook = { enqueue: (a: { clientId: string }) => rings.push(`${a.clientId}: New content`) };
  const fanout = new PurchaseFanoutService(registry, stub(hook), stub(notifications), stub(db));
  const cron = new DripDispatcherCron(stub(db), registry, stub(notifications));
  const packages = { requireOwnedPackage: async () => ({}) };
  const push = new PackagePushService(stub(db), stub(packages), registry, stub(notifications));
  return {
    ...{ people, rows, chat, rings, hooks, cron },
    waiting: (data: Row) => purchases.forEach((p) => add({ client_purchase_id: p.id, ...data })),
    buy: async () => {
      for (const { id } of purchases) {
        await fanout.onPurchaseEntitled({ id }, { entrypoint: 'storefront_guest' }, stub(db));
        fanout.flushAlerts(id);
      }
    },
    push: (mode: 'push_existing' | 'resend') =>
      push.pushContentToExistingBuyers('kim', 'pkg', 'piece', {
        ...{ audience: 'all', fireAt: new Date(), mode, notify: true },
      }),
  };
}

type World = ReturnType<typeof world>;
const ways: Array<[string, (w: World) => Promise<unknown>]> = [
  ['at the purchase', (w) => w.buy()],
  ['at the tick', async (w) => (w.waiting({}), w.cron.runOnce())],
  ['at the tick, a second send', async (w) => (w.waiting({ push_seq: 1 }), w.cron.runOnce())],
  ['by a push', (w) => w.push('push_existing')],
  [
    'by a second push',
    async (w) => (w.waiting({ status: 'fired', materialised_ref: 'm-0' }), w.push('resend')),
  ],
];

describe.each(ways)('a message sent %s', (_way, send) => {
  it('14: each client reads their own first name', async () => {
    const w = world();
    await send(w);
    expect(w.chat.map((m) => [m.to, m.body])).toEqual([
      ['maya', 'Hi Maya.'],
      ['ana', 'Hi Ana.'],
    ]);
  });

  it('15: a check-in brings its card, which names the piece', async () => {
    const w = world({ asset_id: 'check_in' });
    await send(w);
    // PACKAGE-DAYS-BE: a check-in never leaves inside a purchase or a push; the next tick takes it.
    await w.cron.runOnce();
    const card = {
      card_type: 'check_in',
      ref_id: 'piece',
      snapshot: { title: 'Check-in', note: null },
    };
    expect(w.chat.map((m) => m.card)).toEqual([card, card]);
  });

  it('15 pin: any other message brings no card', async () => {
    const w = world();
    await send(w);
    expect(w.chat.map((m) => m.card)).toEqual([undefined, undefined]);
  });

  it('16: the key of the message is the id of its row', async () => {
    const w = world();
    await send(w);
    const ids = ['m-1', 'm-2'].map((ref) => w.rows.find((r) => r.materialised_ref === ref)?.id);
    expect(ids).toEqual([expect.any(String), expect.any(String)]);
    expect(w.chat.map((m) => m.key)).toEqual(ids);
  });

  it('21: one ring for each client, the one of the chat', async () => {
    const w = world();
    await send(w);
    expect(w.rings).toEqual(['maya: message', 'ana: message']);
  });
});

it('14: a name that changes between two messages of one tick is read again', async () => {
  const w = world();
  w.waiting({});
  w.waiting({});
  w.hooks.sent = () => (w.people.maya = 'May Lopez');
  await w.cron.runOnce();
  expect(w.chat.filter((m) => m.to === 'maya').map((m) => m.body)).toEqual(['Hi Maya.', 'Hi May.']);
});

it.each([
  ['a message without a title', {}, 'Message'],
  ['a check-in without a title', { asset_id: 'check_in' }, 'Check-in'],
  ['pin: a message with a title', { display_title: 'Day three' }, 'Day three'],
])('25: %s that cannot be sent is told to the coach once', async (_what, piece, said) => {
  const w = world(piece);
  w.hooks.sent = () => {
    throw new Error('the chat is down');
  };
  w.waiting({ attempt_count: __dripDispatcherConsts.MAX_ATTEMPTS - 1 });
  w.rows.pop();
  await w.cron.runOnce();
  const told = w.rings.filter((r) => r.startsWith('kim'));
  expect(told).toEqual([
    `kim: One of your clients did not get "${said}" from their package. Open the client to give it to them.`,
  ]);
});
