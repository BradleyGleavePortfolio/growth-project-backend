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

/* LS round 2 of #1430: attacks on the fix round. */
const SYD = 'Australia/Sydney';
const CHI = 'America/Chicago';
const say = (line: string) => process.stdout.write(`LS2| ${line}\n`);
const formats = new Map<string, Intl.DateTimeFormat>();
/** 'YYYY-MM-DD HH:MM' by Intl alone, not by the arithmetic under test. */
const wall = (at: Date, zone: string) => {
  if (!formats.has(zone))
    formats.set(
      zone,
      new Intl.DateTimeFormat('en-CA', {
        ...{ timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' },
        ...{ hour: '2-digit', minute: '2-digit' },
      }),
    );
  const p: Row = {};
  for (const { type, value } of formats.get(zone)!.formatToParts(at)) p[type] = value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
/** The first moment at which the clock of `zone` reads `date at`, found by looking. */
const instant = (date: string, at: string, zone: string) => {
  const base = Date.parse(`${date}T${at}:00Z`);
  for (let off = -14 * 60; off <= 14 * 60; off += 15) {
    const t = new Date(base + off * 60_000);
    if (wall(t, zone) === `${date} ${at}`) return t;
  }
  throw new Error(`no ${date} ${at} in ${zone}`);
};
const dayAfter = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const ms = (d: Date) => d.getTime();
jest.setTimeout(600_000);

describe('LS2 A: a day picked by hand', () => {
  const WHO = { maya: LA, cal: NY, hana: HONOLULU, syd: SYD };
  it.each([LA, NY, HONOLULU])('coach in %s: the day the coach read, once', async (coach) => {
    const w = world();
    Object.assign(w.zones, WHO, { kim: coach });
    for (const who of Object.keys(WHO)) await w.buy(who, on(NY, '01-04 12:00'));
    const wrong: string[] = [];
    let [tried, over] = [0, 0];
    for (const base of ['2027-01-12', '2027-03-13', '2027-03-14', '2027-04-03', '2027-11-07'])
      for (const near of [LA, NY, HONOLULU, SYD])
        for (const seconds of [-30, 30]) {
          const now = new Date(ms(instant(base, '00:00', near)) + seconds * 1000);
          for (const ahead of [0, 1, 3])
            for (const how of ['00:00', '09:00'])
              for (const at of [null, '00:00', '05:00', '09:00', '18:30', '23:59']) {
                w.rows.length = w.chat.length = w.pieces.length = 0;
                const day = dayAfter(wall(now, coach).slice(0, 10), ahead);
                const pick = instant(day, how, coach);
                const picked = how === '09:00' && pick < now ? now : pick;
                const piece = w.piece(at ? { offset_days: 2, at } : {});
                jest.setSystemTime(now);
                await w.push(piece, picked);
                await w.until(END);
                for (const [who, zone] of Object.entries(WHO)) {
                  tried += 1;
                  const due = at || ahead ? instant(day, at ?? '09:00', zone) : now;
                  const want = due > now ? due : now;
                  if (due < now && wall(now, zone).slice(0, 10) !== day) over += 1;
                  const got = w.chat.filter((m) => m.to === who).map((m) => m.at.toISOString());
                  if (got.length !== 1 || got[0] !== want.toISOString())
                    wrong.push(
                      `${coach} > ${zone} now ${wall(now, coach)} pick ${day} by ${how} at ${at}: want ${wall(want, zone)} got ${got.map((g) => wall(new Date(g), zone)).join(' + ') || 'nothing'}`,
                    );
                }
              }
        }
    say(`A ${coach}: ${tried} tried, ${wrong.length} wrong; picked today, that day is over where the client is, sent at once: ${over}`);
    wrong.slice(0, 12).forEach((line) => say(`A wrong ${line}`));
    expect(wrong).toEqual([]);
  });

  it('a coach whose phone and profile gave no zone (printed, not judged)', async () => {
    const w = world();
    Object.assign(w.zones, WHO, { kim: null });
    for (const who of Object.keys(WHO)) await w.buy(who, on(NY, '01-04 12:00'));
    const piece = w.piece({ offset_days: 2, at: '18:30' });
    jest.setSystemTime(on(NY, '01-12 10:00'));
    await w.push(piece, on(NY, '01-15 00:00'));
    await w.until(END);
    for (const who of Object.keys(WHO)) say(`A no zone of the coach, in New York, picks 01-15 by midnight: ${who} ${w.read(who).join()}`);
  });
});

describe('LS2 B: the early look', () => {
  const HOUR = 3_600_000;
  const COACHES = [null, LA, NY, HONOLULU, LONDON, SYD];
  const CLIENTS = [LA, NY, HONOLULU, PHOENIX, CHI, SYD];
  const start = (kim: string | null) => {
    const w = world();
    Object.assign(w.zones, { maya: null, kim, profile: null });
    const hours = ['05:00', '18:30', '00:00', '23:59', '09:00'];
    w.piece({ offset_days: 1, at: '05:00' });
    w.piece({ offset_days: 2, at: '18:30' });
    w.piece({ offset_days: 2, at: '00:00' });
    w.piece({ offset_days: 3, at: '23:59' }, { asset_id: 'check_in' });
    w.piece({ release_at: on(kim ?? LA, '01-09 09:00').toISOString() });
    return { w, hours };
  };
  const hourOf = (w: ReturnType<typeof world>, i: number, hours: string[], zone: string) =>
    instant(w.rows[i].cadence_payload.plan.on, hours[i], zone);

  it('never before the hour where the client is, once, whenever the zone is given', async () => {
    const wrong: string[] = [];
    let tried = 0;
    for (const kim of COACHES)
      for (const own of CLIENTS)
        for (const bought of ['01-04 12:00', '01-04 23:30', '01-04 00:10'])
          for (const given of [0.02, 1, 13, 30, 60, null]) {
            const { w, hours } = start(kim);
            const at = on(own, bought);
            await w.buy('maya', at);
            const first = w.rows.map((r) => r.fire_at as Date);
            const known = given === null ? END : new Date(ms(at) + given * HOUR);
            await w.until(known);
            jest.setSystemTime(known);
            if (given !== null) w.zones.maya = own;
            await w.until(END);
            w.rows.forEach((_, i) => {
              tried += 1;
              const sent = w.chat.filter((m) => m.body === `piece-${i + 1}`).map((m) => m.at);
              const due = hourOf(w, i, hours, own);
              const name = `${kim} > ${own} bought ${bought} given +${given}h piece ${i + 1}`;
              if (sent.length !== 1) return wrong.push(`${name}: ${sent.length} times`);
              if (sent[0] > known && sent[0] < due) wrong.push(`${name}: ${wall(sent[0], own)} before ${wall(due, own)}`);
              const look = first[i] > due ? first[i] : due;
              if (first[i] > known && ms(sent[0]) !== ms(look))
                wrong.push(`${name}: ${wall(sent[0], own)} and not ${wall(look, own)}`);
            });
            if (w.rows.some((r) => r.attempt_count !== 1)) wrong.push(`${kim} > ${own}: attempts`);
          }
    say(`B: ${tried} tried, ${wrong.length} wrong`);
    wrong.slice(0, 12).forEach((line) => say(`B wrong ${line}`));
    expect(wrong).toEqual([]);
  });

  it('one read of the client fails once, the zone given an hour after the purchase (printed; once is judged)', async () => {
    const early = new Map<string, number>();
    const late = new Map<string, number>();
    let [tried, twice] = [0, 0];
    for (const kim of COACHES)
      for (const own of CLIENTS)
        for (let nth = 0; nth < 8; nth++) {
          const { w, hours } = start(kim);
          const at = on(own, '01-04 12:00');
          await w.buy('maya', at);
          const first = w.rows.map((r) => r.fire_at as Date);
          await w.until(new Date(ms(at) + HOUR));
          w.zones.maya = own;
          let reads = 0;
          w.hooks.zone = (whose) => {
            if (whose === 'maya' && reads++ === nth) throw new Error('the database is away');
          };
          await w.until(END);
          w.rows.forEach((_, i) => {
            tried += 1;
            const sent = w.chat.filter((m) => m.body === `piece-${i + 1}`).map((m) => m.at);
            if (sent.length !== 1) return (twice += 1);
            const due = hourOf(w, i, hours, own);
            const look = first[i] > due ? first[i] : due;
            const by = Math.round((ms(sent[0]) - ms(look)) / HOUR);
            const name = `coach ${kim} client ${own}`;
            if (sent[0] < due) early.set(name, Math.max(early.get(name) ?? 0, Math.round((ms(due) - ms(sent[0])) / HOUR)));
            else if (by > 0) late.set(name, Math.max(late.get(name) ?? 0, by));
          });
        }
    say(`B fail once: ${tried} tried, ${twice} not once`);
    for (const [name, h] of early) say(`B fail once EARLY by ${h} h: ${name}`);
    for (const [name, h] of late) say(`B fail once late by ${h} h: ${name}`);
    expect(twice).toBe(0);
  });

  it('two servers and a server that dies between the looks: once, at the hour', async () => {
    const { w } = start(NY);
    await w.buy('maya', on(HONOLULU, '01-04 12:00'));
    w.zones.maya = HONOLULU;
    const row = w.rows[0];
    const look = row.fire_at as Date;
    jest.setSystemTime(look);
    await Promise.all([w.cron.runOnce(), w.cron.runOnce()]);
    expect([w.chat.length, row.status, row.attempt_count, wall(row.fire_at, HONOLULU)]).toEqual([0, 'pending', 0, '2027-01-05 05:00']);
    // Dead after the take: the row is found again when the take is old.
    Object.assign(row, { status: 'dispatching', locked_at: row.fire_at });
    await w.tick(new Date(ms(row.fire_at) + 60_000));
    const before = w.chat.length;
    await w.tick(new Date(ms(row.fire_at) + 2 * HOUR));
    await w.tick(new Date(ms(row.fire_at) + 4 * HOUR));
    say(`B dies after the take: ${before} then ${w.chat.filter((m) => m.body === 'piece-1').map((m) => wall(m.at, HONOLULU)).join(' + ')}`);
    expect([before, w.chat.filter((m) => m.body === 'piece-1').length]).toEqual([0, 1]);
  });

  it.each(['before the first look', 'between the looks', 'in the middle of the first look'])(
    'the money back %s: nothing comes',
    async (when) => {
      const { w } = start(NY);
      await w.buy('maya', on(HONOLULU, '01-04 12:00'));
      w.zones.maya = HONOLULU;
      const back = (cancel: boolean) => {
        Object.assign(w.purchases[0], { status: 'refunded', entitlement_active: false });
        if (cancel) w.rows.forEach((r) => (r.status = 'canceled'));
      };
      if (when === 'before the first look') back(false);
      if (when === 'in the middle of the first look') w.hooks.zone = () => back(true);
      await w.tick(w.rows[0].fire_at);
      if (when === 'between the looks') back(false);
      await w.until(END);
      expect([w.chat, new Set(w.rows.map((r) => r.status))]).toEqual([[], new Set(['canceled'])]);
    },
  );

  it('no server for a while: 12 hours late counts from which look (printed)', async () => {
    for (const known of [false, true]) {
      const w = world();
      Object.assign(w.zones, { maya: known ? HONOLULU : null, kim: NY, profile: null });
      w.piece({ offset_days: 1, at: '05:00' });
      await w.buy('maya', on(HONOLULU, '01-04 12:00'));
      w.zones.maya = HONOLULU;
      await w.tick(on(HONOLULU, '01-05 13:00'));
      say(`B away until 13:00 for a text of 5:00 in Honolulu, zone known at the purchase ${known}: ${w.rows[0].status} ${w.read('maya').join()}`);
    }
  });

  it('5: a row that stands since before this change goes out at its moment, wherever the client is', async () => {
    const w = world();
    const piece = w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    Object.assign(w.rows[0], { cadence_payload: { offset_days: 1 }, fire_at: on(NY, '01-05 23:00') });
    w.zones.maya = HONOLULU;
    await w.until(END);
    expect(w.read('maya', NY)).toEqual([`01-05 23:00 ${piece}`]);
  });

  it('On a date by nine in the morning of the coach (printed; the rule of point 3)', async () => {
    for (const kim of [NY, LA, HONOLULU])
      for (const own of [LA, HONOLULU, SYD]) {
        const w = world();
        Object.assign(w.zones, { maya: own, kim });
        w.piece({ release_at: on(kim, '01-15 09:00').toISOString(), at: '18:30' });
        await w.buy('maya', on(NY, '01-04 12:00'));
        await w.until(END);
        say(`B On a date 01-15 picked in ${kim}, client in ${own}: ${w.read('maya').join()}`);
      }
  });
});
