// @ts-nocheck
/**
 * PACKAGE-DAYS-BE: a package sends its messages and check-ins on their day, at the coach's hour, on the client's own
 * clock, once, and never one that should not come. The real fan-out, dispatcher, push service, contents service,
 * registry and message resolver run on one small stand-in for the database; the chat writes down what it was asked to
 * send, and when. Coach Kim and the clients Maya, Ben and Ana are made up. The number in a name is the point of the
 * job it holds. "pin:" cases are green on main and must stay green; the others are red there.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { zonedParts, zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { SubCoachOutOfScopeError } from '../../src/packages/asset-resolvers/assignable-asset-resolver.errors';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { stub } from '../utils/trial-fakes';

type Row = Record<string, any>;
const NY = 'America/New_York';
const LA = 'America/Los_Angeles';
const HONOLULU = 'Pacific/Honolulu';
const PHOENIX = 'America/Phoenix';
const LONDON = 'Europe/London';

/** 'MM-DD HH:MM' of 2027 on the clock of `zone`. */
const on = (zone: string, wall: string) => {
  const [month, day, hour, minute] = wall.split(/[- :]/).map(Number);
  return zonedWallTimeToUtc(2027, month, day, hour, minute, zone);
};
const reads = (at: Date, zone: string) => {
  const p = zonedParts(at, zone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
};
const num = (v: unknown) => (v instanceof Date ? v.getTime() : v) as number;

function world() {
  const zones: Record<string, string | null> = { maya: NY, ben: LA, ana: NY, kim: null };
  const pieces: Row[] = [];
  const purchases: Row[] = [];
  const rows: Row[] = [];
  const fanouts: Row[] = [];
  const checkIns: Row[] = [];
  const events: string[] = [];

  const fits = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (key === 'OR') return (want as Row[]).some((w) => fits(row, w));
      if (key === 'AND') return (want as Row[]).every((w) => fits(row, w));
      if (key === 'client_purchase') {
        const who = (want as Row).client_user_id as string | undefined;
        const sale = purchases.find((p) => p.id === row.client_purchase_id);
        return !who || sale?.client_user_id === who;
      }
      const has = row[key] ?? null;
      if (want === null || typeof want !== 'object' || want instanceof Date)
        return num(has) === num(want);
      const w = want as Row;
      if (w.in) return (w.in as unknown[]).includes(has);
      if (w.notIn) return !(w.notIn as unknown[]).includes(has);
      if ('not' in w && has === null) return false;
      if (w.lte) return has !== null && num(has) <= num(w.lte);
      if (w.lt) return has !== null && num(has) < num(w.lt);
      return true;
    });
  const set = async ({ where, data }: Row) => {
    const hit = rows.filter((r) => fits(r, where));
    for (const r of hit)
      for (const [key, v] of Object.entries(data as Row))
        r[key] = v?.increment ? (r[key] as number) + v.increment : v;
    return { count: hit.length };
  };
  const list =
    (from: Row[]) =>
    async ({ where }: Row = {}) =>
      from.filter((r) => fits(r, where)).map((r) => ({ ...r }));
  const one = (from: Row[]) => async (args: Row) => (await list(from)(args))[0] ?? null;
  const hooks = {
    read: () => undefined as unknown,
    send: (_to: string) => undefined as unknown,
    zone: (_whose: string) => undefined as unknown,
  };
  const db: Row = {
    notificationPreferences: {
      findUnique: async ({ where }: Row) => {
        events.push('zone');
        hooks.zone(where.user_id);
        const timezone = zones[where.user_id];
        return timezone ? { timezone, timezone_updated_at: new Date() } : null;
      },
    },
    coachProfile: {
      findUnique: async ({ where }: Row) =>
        where.user_id === 'kim'
          ? { timezone: 'profile' in zones ? zones.profile : zones.kim }
          : null,
    },
    user: { findUnique: async () => ({ coach_id: 'kim', name: 'Maya Lopez', email: '' }) },
    checkIn: {
      findUnique: async ({ where }: Row) =>
        one(checkIns)({ where: where.CheckIn_user_id_date_key }),
    },
    clientPurchase: { findUnique: one(purchases), findMany: list(purchases) },
    coachPackageContent: {
      findMany: async (args: Row) => {
        const found = await list(pieces)(args);
        hooks.read();
        return found;
      },
      findFirst: one(pieces),
      findUnique: one(pieces),
      create: async ({ data }: Row) => ({ ...data }),
      update: async ({ where, data }: Row) =>
        Object.assign(
          pieces.find((p) => p.id === where.id)!,
          data,
        ),
    },
    scheduledDrop: {
      findMany: list(rows),
      findUnique: one(rows),
      ...{ update: set, updateMany: set },
      createMany: async ({ data }: { data: Row[] }) => {
        const key = (r: Row) => `${r.client_purchase_id} ${r.content_id} ${r.push_seq ?? 0}`;
        const fresh = data.filter((d) => !rows.some((r) => key(r) === key(d)));
        for (const d of fresh)
          rows.push({
            ...{ id: `row-${rows.length + 1}`, push_seq: 0, attempt_count: 0, locked_at: null },
            ...{ materialised_ref: null, next_retry_at: null, created_at: new Date(), ...d },
          });
        return { count: fresh.length };
      },
    },
    dripResolverMarker: {
      ...{ create: async () => ({}), update: async () => ({}) },
      createMany: async () => ({ count: 0 }),
    },
    purchaseFanout: {
      findUnique: one(fanouts),
      upsert: async ({ where, create }: Row) => {
        if (!(await one(fanouts)({ where }))) fanouts.push({ id: 'f', ...create });
      },
      update: async () => ({}),
    },
    $executeRaw: async () => 1,
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      events.push('begin');
      const answer = await run(db);
      events.push('commit');
      return answer;
    },
  };

  const chat: Array<{ to: string; body: string; at: Date }> = [];
  const told: string[] = [];
  const messaging = {
    sendAsCoach: async (_coach: string, to: string, payload: Row) => {
      hooks.send(to);
      chat.push({ to, body: String(payload.body), at: new Date() });
      return { id: `m-${chat.length}` };
    },
  };
  const scope = { resolve: async () => ({ actingCoachId: 'kim' }), onlyInTx: async () => false };
  const other = {
    assetType: 'pdf',
    canHandle: (type: string) => type !== 'auto_message',
    materialise: async (input: Row) => ({ materialisedRef: `given-${input.scheduledDropId}` }),
  };
  const registry = new AssignableAssetResolverRegistry([
    new AutoMessageAssetResolver(stub(messaging), stub(scope), stub(db)),
    stub(other),
  ]);
  const notifications = {
    createNotification: async (n: Row) => told.push(`${n.user_id}: ${n.body}`),
    sendPush: async () => null,
  };
  const packages = { requireOwnedPackage: async () => ({}) };
  const sub = { getHeadCoachIdForSubCoach: async () => null };
  const fanout = new PurchaseFanoutService(registry, undefined, undefined, stub(db));
  const cron = new DripDispatcherCron(stub(db), registry, stub(notifications));
  const push = new PackagePushService(stub(db), stub(packages), registry, stub(notifications));
  const contents = new PackageContentsService(
    stub(db),
    stub(packages),
    stub(sub),
    stub({ write: async () => undefined }),
  );

  const w = {
    ...{ zones, pieces, purchases, rows, checkIns, events, chat, told, hooks, contents, cron },
    /** A text of the package, unless `over` says another thing. */
    piece: (cadence_payload: Row = {}, over: Row = {}) => {
      const id = `piece-${pieces.length + 1}`;
      const kind = cadence_payload.release_at ? 'fixed_calendar' : 'relative_to_purchase';
      pieces.push({
        ...{ id, package_id: 'pkg', asset_type: 'auto_message', asset_id: 'message' },
        ...{ asset_revision_id: null, display_order: pieces.length, display_title: null },
        ...{ display_caption: id, removed_at: null, cadence_payload },
        cadence_kind:
          'offset_days' in cadence_payload || cadence_payload.release_at ? kind : 'immediate',
        ...over,
      });
      return id;
    },
    /** `who` pays at `at`: the purchase and the fan-out, by the clock of that moment. */
    buy: async (who: string, at: Date, over: Row = {}) => {
      jest.setSystemTime(at);
      const id = `buy-${purchases.length + 1}`;
      purchases.push({
        ...{ id, client_user_id: who, coach_user_id: 'kim', package_id: 'pkg', status: 'paid' },
        ...{ entitlement_active: true, billing_type: 'one_time', created_at: at, ...over },
      });
      await w.entitled(id);
      return id;
    },
    /** The payment service says that this purchase is paid, now. */
    entitled: async (id: string) => {
      const purchaseTime = new Date();
      await fanout.onPurchaseEntitled(
        { id },
        { entrypoint: 'invite_grant', purchaseTime },
        stub(db),
      );
    },
    tick: async (at: Date) => {
      jest.setSystemTime(at);
      await cron.runOnce();
    },
    /** The dispatcher runs at every moment something is due, until `end`. */
    until: async (end: Date) => {
      for (let i = 0; i < 200; i++) {
        const due = rows.filter((r) => r.status === 'pending' && r.fire_at && r.fire_at <= end);
        if (due.length === 0) return;
        const next = Math.min(...due.map((r) => num(r.fire_at)));
        await w.tick(new Date(Math.max(next, Date.now())));
      }
      throw new Error('it never ends');
    },
    push: (piece: string, picked: Date, pressedBy = 'kim') =>
      push.pushContentToExistingBuyers('kim', 'pkg', piece, {
        ...{ pressedBy },
        ...{ audience: 'all', fireAt: picked, mode: 'push_existing', notify: true },
      }),
    /** What stands in the chat of `who`: when, on the client's clock, and what. */
    read: (who: string, zone = zones[who] ?? LA) =>
      chat.filter((m) => m.to === who).map((m) => `${reads(m.at, zone)} ${m.body}`),
    state: (piece: string) => rows.filter((r) => r.content_id === piece).map((r) => r.status),
    due: (piece: string, zone = NY) =>
      rows
        .filter((r) => r.content_id === piece)
        .map((r) => (r.fire_at ? reads(r.fire_at, zone) : null)),
  };
  return w;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
});
afterEach(() => jest.useRealTimers());

const END = on(NY, '12-31 12:00');
const blocked = () => {
  throw new ForbiddenException({ error: 'BLOCKED', message: 'Messages cannot be sent' });
};


const SYDNEY = 'Australia/Sydney';
/** An own reading of the clock, not the one the change uses. */
const own = new Map<string, Intl.DateTimeFormat>();
const clock = (at: Date, zone: string) => {
  let f = own.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    own.set(zone, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
};
const say = (line: string) => process.stdout.write(`LO2 ${line}\n`);
const MIN = 60_000;

describe('LO round 2: a day picked by hand', () => {
  const coaches = [LA, NY, HONOLULU];
  const clients: Array<[string, string]> = [['c1', LA], ['c2', NY], ['c3', HONOLULU], ['c4', SYDNEY]];
  const kinds: Array<[string, Row, Row]> = [
    ['now', {}, {}],
    ['00:00', { offset_days: 2, at: '00:00' }, {}],
    ['05:00', { offset_days: 2, at: '05:00' }, {}],
    ['18:30', { offset_days: 2, at: '18:30' }, {}],
    ['23:59', { offset_days: 2, at: '23:59' }, { asset_id: 'check_in' }],
  ];
  it.each(coaches)('coach in %s', async (coach) => {
    const wrong: string[] = [];
    const seen: Record<string, number> = {};
    const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
    for (const day of ['01-12', '03-13', '11-06', '12-30']) {
      // Just before and just after each midnight: the coach's own and each client's, and two hours of the day.
      const moments = new Set<number>();
      for (const zone of [coach, ...clients.map(([, z]) => z)])
        for (const d of [0, 1]) {
          const midnight = on(zone, `${day} 00:00`).getTime() + d * 24 * 60 * MIN;
          for (const off of [-1, 0, 1]) moments.add(midnight + off * MIN);
        }
      moments.add(on(coach, `${day} 08:10`).getTime()).add(on(coach, `${day} 16:20`).getTime());
      for (const t of moments)
        for (const ahead of [0, 1, 3])
          for (const phone of ['store', '1273'])
            for (const [kind, payload, over] of kinds) {
              const w = world();
              Object.assign(w.zones, { kim: coach, profile: null }, Object.fromEntries(clients));
              for (const [who] of clients) await w.buy(who, on(NY, '01-04 12:00'));
              const piece = w.piece(payload, over);
              const now = new Date(t);
              const today = clock(now, coach).date;
              const [y, m, d] = today.split('-').map(Number);
              const p = new Date(Date.UTC(y, m - 1, d + ahead));
              const picked = p.toISOString().slice(0, 10);
              const start = zonedWallTimeToUtc(p.getUTCFullYear(), p.getUTCMonth() + 1, p.getUTCDate(), phone === 'store' ? 0 : 9, 0, coach);
              jest.setSystemTime(now);
              // Both phones send this very moment for today.
              await w.push(piece, ahead === 0 ? now : start);
              await w.until(on(NY, '12-31 23:00') > now ? new Date(t + 6 * 24 * 60 * MIN) : now);
              for (const [who, zone] of clients) {
                const got = w.chat.filter((c) => c.to === who);
                const name = `coach ${coach} at ${clock(now, coach).date} ${clock(now, coach).time} picks ${picked} (${phone}), ${kind}, client ${zone}`;
                if (got.length !== 1) { wrong.push(`${name}: ${got.length} messages`); continue; }
                const [there, atNow] = [clock(got[0].at, zone), clock(now, zone)];
                const hour = kind === 'now' ? '09:00' : kind;
                if (kind === 'now' && ahead === 0) {
                  if (got[0].at.getTime() !== t) wrong.push(`${name}: right away came ${there.date} ${there.time}`);
                  else count('right away, at once');
                } else if (got[0].at.getTime() > t) {
                  if (there.date !== picked || there.time !== hour) wrong.push(`${name}: came ${there.date} ${there.time}`);
                  else count('on the picked day at the hour');
                } else if (`${picked} ${hour}` > `${atNow.date} ${atNow.time}`) {
                  wrong.push(`${name}: too early, ${there.date} ${there.time}`);
                } else count(there.date === picked ? 'on the picked day, its hour gone by: at once' : 'the picked day is over where the client is: at once');
              }
            }
    }
    say(`BYHAND coach ${coach}: ${JSON.stringify(seen)} wrong ${wrong.length}`);
    wrong.slice(0, 12).forEach((x) => say(`WRONG ${x}`));
    expect(wrong).toEqual([]);
  }, 600_000);
});

describe('LO round 2: a client who gives the zone late', () => {
  it.each([LA, NY, HONOLULU, null])('coach in %s', async (coach) => {
    const wrong: string[] = [];
    const seen: Record<string, number> = {};
    const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
    const guess = coach ?? LA;
    for (const zone of [LA, NY, 'America/Chicago', HONOLULU])
      for (const at of ['00:00', '02:30', '05:00', '09:00', '18:30', '23:59'])
        for (const gives of ['never', '01-04 13:00', '01-05 04:40', '01-05 06:10', '01-05 08:40', '01-05 19:10', '01-06 01:10'])
          for (const from of ['01-04 12:00', '01-04 01:00', '01-04 23:30']) {
            const w = world();
            Object.assign(w.zones, { maya: null, kim: coach, profile: null });
            const piece = w.piece({ offset_days: 1, at });
            const bought = on(NY, from);
            await w.buy('maya', bought);
            const given = gives === 'never' ? Infinity : on(NY, gives).getTime();
            const first = w.rows[0].fire_at.getTime();
            const date = w.rows[0].cadence_payload.plan.on;
            for (let t = bought.getTime(); t < bought.getTime() + 3.5 * 24 * 60 * MIN; t += 10 * MIN) {
              if (t >= given) w.zones.maya = zone;
              if (w.rows.some((r) => r.status === 'pending' && r.fire_at <= t)) await w.tick(new Date(t));
            }
            const name = `coach ${coach} client ${zone} gives ${gives} hour ${at} bought ${from} NY`;
            const got = w.chat.filter((c) => c.to === 'maya');
            if (got.length !== 1) { wrong.push(`${name}: ${got.length} messages, ${w.state(piece)}`); continue; }
            const s = got[0].at.getTime();
            const zoneThen = s >= given ? zone : guess;
            const there = clock(got[0].at, zoneThen);
            const late = `${there.date} ${there.time}`;
            if (late < `${date} ${at}`) { wrong.push(`${name}: sent early, ${late}`); continue; }
            const [h, m] = at.split(':').map(Number);
            const exact = (Date.UTC(+there.date.slice(0, 4), +there.date.slice(5, 7) - 1, +there.date.slice(8), +there.time.slice(0, 2), +there.time.slice(3)) - Date.UTC(2027, +date.slice(5, 7) - 1, +date.slice(8), h, m)) / MIN;
            if (exact < 10) count('at the hour');
            else if (given > first) count('zone given after the first look: later that day');
            else if (bought.getTime() >= first) count('bought after the hour: at once');
            else wrong.push(`${name}: ${exact} minutes after the hour (${late})`);
          }
    say(`EARLY coach ${coach}: ${JSON.stringify(seen)} wrong ${wrong.length}`);
    wrong.slice(0, 12).forEach((x) => say(`WRONG ${x}`));
    expect(wrong).toEqual([]);
  }, 600_000);

  it('one failed read at the first look: what a client in Los Angeles or Honolulu gets, coach in New York', async () => {
    for (const zone of [LA, HONOLULU]) {
      const w = world();
      Object.assign(w.zones, { maya: null, kim: NY, profile: null });
      w.piece({ offset_days: 1, at: '05:00' });
      await w.buy('maya', on(NY, '01-04 12:00'));
      w.zones.maya = zone;
      let failed = 0;
      w.hooks.zone = (whose) => {
        if (whose !== 'maya' || failed++) return;
        throw new Error('the database is away');
      };
      await w.until(END);
      say(`FAILREAD client ${zone}: ${w.read('maya', zone)}`);
    }
  });
});
