/**
 * PACKAGE-DAYS-BE: a package sends its messages and check-ins on their day, at the coach's hour, on the client's own
 * clock, once, and never one that should not come. The real fan-out, dispatcher, push service, contents service,
 * registry and message resolver run on one small stand-in for the database; the chat writes down what it was asked to
 * send, and when. Coach Kim and the clients Maya, Ben and Ana are made up. The number in a name is the point of the
 * job it holds. "pin:" cases are green on main and must stay green; the others are red there.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { zonedParts, zonedWallTimeToUtc } from '../src/broadcasts/tz';
import { AssignableAssetResolverRegistry } from '../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { SubCoachOutOfScopeError } from '../src/packages/asset-resolvers/assignable-asset-resolver.errors';
import { AutoMessageAssetResolver } from '../src/packages/asset-resolvers/auto-message.resolver';
import { DripDispatcherCron } from '../src/packages/drip-dispatcher.cron';
import { CoachPackageContentsController } from '../src/packages/package-contents.controller';
import { PackageContentsService } from '../src/packages/package-contents.service';
import { PackagePushService } from '../src/packages/package-push.service';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { stub } from './utils/trial-fakes';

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
        Object.assign(pieces.find((p) => p.id === where.id)!, data),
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

describe('the day and the hour', () => {
  describe.each([NY, LA, HONOLULU, PHOENIX])('in %s, bought on Monday 01-04 at 23:00', (zone) => {
    it.each([
      [undefined, 0, '01-04 23:00'],
      [undefined, 1, '01-05 09:00'],
      [undefined, 2, '01-06 09:00'],
      [undefined, 6, '01-10 09:00'],
      ['18:30', 2, '01-06 18:30'],
      ['05:00', 2, '01-06 05:00'],
      ['00:00', 1, '01-05 00:00'],
      ['23:59', 1, '01-05 23:59'],
    ])('1: at %s, %i days after Day 1, it comes %s', async (at, offset_days, comes) => {
      const w = world();
      w.zones.maya = zone;
      const piece = w.piece({ offset_days, ...(at && { at }) });
      await w.buy('maya', on(zone, '01-04 23:00'));
      await w.until(END);
      expect(w.read('maya')).toEqual([`${comes} ${piece}`]);
    });
  });

  it('1: bought at 3:00, Day 1 comes at 9:00 the same day', async () => {
    const w = world();
    w.piece({ offset_days: 0 });
    await w.buy('maya', on(NY, '01-04 03:00'));
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-04 09:00 piece-1']);
  });

  it('1: bought at 23:59:59.900, the second reading of the clock after midnight: Day 1 within a minute', async () => {
    const w = world();
    w.piece({ offset_days: 0 });
    w.piece({ offset_days: 1 });
    const bought = new Date(on(NY, '01-05 00:00').getTime() - 100);
    w.hooks.read = () => jest.setSystemTime(bought.getTime() + 300);
    await w.buy('maya', bought);
    expect(w.due('piece-1')).toEqual(['01-04 23:59']);
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-05 00:00 piece-1', '01-05 09:00 piece-2']);
  });

  it.each([
    ['03-12 23:00', undefined, ['03-13 09:00', '03-14 09:00', '03-15 09:00']],
    ['03-12 23:00', '02:30', ['03-13 02:30', '03-14 03:30', '03-15 02:30']],
    ['11-05 23:00', undefined, ['11-06 09:00', '11-07 09:00', '11-08 09:00']],
    ['11-05 23:00', '01:30', ['11-06 01:30', '11-07 01:30', '11-08 01:30']],
  ])('1: over a change of the clocks, bought %s, hour %s: once a day', async (at, hour, comes) => {
    const w = world();
    for (const offset_days of [1, 2, 3])
      w.piece({ offset_days, ...(hour && { at: hour }) }, { display_caption: 'x' });
    await w.buy('maya', on(NY, at));
    await w.until(END);
    expect(w.read('maya')).toEqual(comes.map((c) => `${c} x`));
  });

  it('1: east of Greenwich too, an hour that is skipped comes just after, never before', async () => {
    const w = world();
    w.zones.maya = LONDON;
    w.piece({ offset_days: 1, at: '01:30' });
    await w.buy('maya', on(LONDON, '03-27 12:00'));
    await w.until(END);
    expect(w.read('maya')).toEqual(['03-28 02:30 piece-1']);
  });

  it('1: any other piece is there at 0:00 of its day, on Day 1 at the purchase', async () => {
    const w = world();
    const pdf = { asset_type: 'pdf' };
    w.piece({ offset_days: 0 }, pdf);
    w.piece({ offset_days: 2 }, pdf);
    await w.buy('maya', on(NY, '01-04 23:00'));
    expect([w.state('piece-1'), w.due('piece-1'), w.due('piece-2')]).toEqual([
      ['fired'],
      ['01-04 23:00'],
      ['01-06 00:00'],
    ]);
  });

  it.each([
    ["the client's own", HONOLULU, NY, HONOLULU],
    ["the coach's when the client has none", null, NY, NY],
    ['Los Angeles when nobody has one', null, null, LA],
    ["the coach's when the client's is false", 'Mars/Base', PHOENIX, PHOENIX],
    ['Los Angeles when both are false', 'Mars/Base', 'Nowhere', LA],
  ])('2: the clock is %s', async (_whose, client, coach, zone) => {
    const w = world();
    Object.assign(w.zones, { maya: client, kim: coach });
    w.piece({ offset_days: 1 });
    await w.buy('maya', on(zone, '01-04 23:00'));
    await w.until(END);
    expect(w.read('maya', zone)).toEqual(['01-05 09:00 piece-1']);
  });

  it('3: on a date it comes at its hour of that date where the client is', async () => {
    const w = world();
    w.piece({ release_at: on(NY, '01-08 09:00').toISOString(), at: '18:30' });
    for (const who of ['maya', 'ben']) await w.buy(who, on(NY, '01-04 12:00'));
    await w.until(END);
    expect([w.read('maya'), w.read('ben')]).toEqual([
      ['01-08 18:30 piece-1'],
      ['01-08 18:30 piece-1'],
    ]);
  });

  it('3: bought on that date after the hour it comes at once; a day later it is not planned at all', async () => {
    const w = world();
    const release_at = on(NY, '01-08 09:00').toISOString();
    w.piece({ release_at });
    w.piece({ release_at }, { asset_type: 'pdf' });
    await w.buy('maya', on(NY, '01-08 20:00'));
    await w.tick(on(NY, '01-08 20:00'));
    await w.buy('ana', on(NY, '01-09 00:01'));
    await w.until(END);
    expect([w.read('maya'), w.read('ana')]).toEqual([['01-08 20:00 piece-1'], []]);
    expect([w.state('piece-1'), w.state('piece-2')]).toEqual([['delivered'], ['fired', 'fired']]);
  });

  it("5: the client's row carries Day 1 and its date; the coach's piece and other pieces never do", async () => {
    const w = world();
    const release_at = on(NY, '01-08 09:00').toISOString();
    w.piece({ offset_days: 2, at: '18:30' });
    w.piece({ release_at });
    w.piece({ offset_days: 2 }, { asset_type: 'pdf' });
    w.piece();
    await w.buy('maya', on(NY, '01-04 23:00'));
    const day1 = '2027-01-04';
    expect(w.rows.map((r) => r.cadence_payload)).toEqual([
      { offset_days: 2, at: '18:30', plan: { day1, on: '2027-01-06' } },
      { release_at, plan: { day1, on: '2027-01-08' } },
      { offset_days: 2 },
      {},
    ]);
    expect(w.pieces.filter((p) => p.cadence_payload.plan)).toEqual([]);
  });

  it('6: only a "Right away" message is sent inside the purchase; a tick later all are there', async () => {
    const w = world();
    const check = { asset_id: 'check_in' };
    w.piece();
    w.piece({ offset_days: 0 });
    w.piece({ release_at: on(NY, '01-04 09:00').toISOString() });
    w.piece({}, check);
    await w.buy('maya', on(NY, '01-04 23:00'));
    expect(w.read('maya')).toEqual(['01-04 23:00 piece-1']);
    await w.tick(on(NY, '01-04 23:01'));
    expect(w.chat.map((m) => m.body).sort()).toEqual(['piece-1', 'piece-2', 'piece-3', 'piece-4']);
  });

  describe('7: the hour a coach may write', () => {
    const answer = (call: Promise<unknown>) =>
      call.then(
        () => 'saved',
        (e: { getResponse?: () => Row }) => e.getResponse?.() ?? String(e),
      );
    const both = async (asset_type: string, cadence_kind: string, cadence_payload: Row) => {
      const w = world();
      const asset_id = asset_type === 'auto_message' ? 'message' : 'x';
      const body = { asset_type, asset_id, cadence_kind, cadence_payload };
      Object.assign(w.contents, { assertAssetOwnedByCoach: async () => undefined });
      const id = w.piece({}, { asset_type });
      return [
        await answer(w.contents.attach('kim', 'kim', 'pkg', { ...body, display_caption: 'Hi.' })),
        await answer(w.contents.patch('kim', 'pkg', id, { cadence_kind, cadence_payload })),
      ];
    };
    const release_at = '2027-01-08T14:00:00Z';

    it.each(['00:00', '05:00', '18:30', '23:59'])(
      '7: %s is saved on a day and on a date',
      async (at) => {
        expect([
          ...(await both('auto_message', 'relative_to_purchase', { offset_days: 2, at })),
          ...(await both('auto_message', 'fixed_calendar', { release_at, at })),
        ]).toEqual(Array(4).fill('saved'));
      },
    );

    it.each([
      ['24:00', 'relative_to_purchase', { offset_days: 2, at: '24:00' }],
      ['9:00', 'relative_to_purchase', { offset_days: 2, at: '9:00' }],
      ['09:60', 'fixed_calendar', { release_at, at: '09:60' }],
      ['an hour on Right away', 'immediate', { at: '09:00' }],
      ['an hour on On completion', 'on_completion', { at: '09:00' }],
    ])('7: %s is refused', async (_what, kind, payload) => {
      const refused = expect.objectContaining({ error: 'CADENCE_INVALID' });
      expect(await both('auto_message', kind, payload)).toEqual([refused, refused]);
    });

    it('7: an hour on a workout is refused in words', async () => {
      const refused = {
        ...{ error: 'CADENCE_INVALID', message: 'Only messages and check-ins have an hour.' },
      };
      expect(
        await both('workout_plan', 'relative_to_purchase', { offset_days: 2, at: '09:00' }),
      ).toEqual([refused, refused]);
    });

    it('7 pin: the plan of a client and what is not built yet are refused in a piece', async () => {
      for (const more of [{ plan: { day1: 'x', on: 'y' } }, { repeat: { every_days: 7 } }]) {
        const answers = await both('auto_message', 'relative_to_purchase', {
          offset_days: 2,
          ...more,
        });
        expect(answers).not.toContain('saved');
      }
    });
  });
});

describe('sent by hand to clients who bought before', () => {
  const sold = async (payload: Row, over: Row = {}) => {
    const w = world();
    for (const who of ['maya', 'ben']) await w.buy(who, on(NY, '01-04 12:00'));
    return { w, piece: w.piece(payload, over) };
  };

  it.each([
    ['a day with its hour', { offset_days: 2, at: '18:30' }, {}, '01-15 18:30'],
    ['a day without an hour', { offset_days: 2 }, {}, '01-15 09:00'],
    ['Right away', {}, {}, '01-15 09:00'],
    ['On completion', {}, { cadence_kind: 'on_completion' }, '01-15 09:00'],
    ['a check-in', { offset_days: 6, at: '05:00' }, { asset_id: 'check_in' }, '01-15 05:00'],
  ])(
    '8: %s, for Friday 01-15: on Friday at its hour where each is',
    async (_what, p, over, comes) => {
      const { w, piece } = await sold(p, over);
      jest.setSystemTime(on(NY, '01-12 10:00'));
      await w.push(piece, on(NY, '01-15 09:00'));
      expect(w.rows.map((r) => r.cadence_payload)).toEqual(
        Array(2).fill({ ...p, plan: { day1: '2027-01-04', on: '2027-01-15', hand: true } }),
      );
      await w.until(END);
      expect([w.read('maya'), w.read('ben')]).toEqual([
        [`${comes} ${piece}`],
        [`${comes} ${piece}`],
      ]);
    },
  );

  it('8: the zones are read before the transaction, once for the coach and for each client', async () => {
    const { w, piece } = await sold({ offset_days: 2 });
    jest.setSystemTime(on(NY, '01-12 10:00'));
    w.events.length = 0;
    await w.push(piece, on(NY, '01-15 09:00'));
    // The coach who presses, that coach's phone again for the calendar's zone (new with #1440), then the two clients.
    expect(w.events).toEqual(['zone', 'zone', 'zone', 'zone', 'begin', 'commit']);
  });

  it.each([
    ['Right away', {}, '10:00'],
    ['Right away', {}, '06:10'],
    ['Right away', {}, '23:30'],
    ['a day at 9:00', { offset_days: 2 }, '20:00'],
    ['a day at 18:30, by the midnight of today', { offset_days: 2, at: '18:30' }, '22:15'],
  ])(
    '8, 10c pin: %s sent for today at %s goes out within a minute, once',
    async (_what, p, clock) => {
      const w = world();
      await w.buy('maya', on(NY, '01-04 12:00'));
      const piece = w.piece(p);
      const now = on(NY, `01-12 ${clock}`);
      jest.setSystemTime(now);
      await w.push(piece, on(NY, '01-12 00:00'));
      await w.tick(new Date(now.getTime() + 60_000));
      await w.tick(new Date(now.getTime() + 120_000));
      expect(w.chat).toHaveLength(1);
      expect(num(w.chat[0].at) - now.getTime()).toBeLessThanOrEqual(60_000);
    },
  );

  it('6, 8: a check-in "Right away" sent for today is not sent inside the push, and not held by its gate', async () => {
    const w = world();
    await w.buy('maya', on(NY, '01-04 12:00'));
    const piece = w.piece({}, { asset_id: 'check_in' });
    jest.setSystemTime(on(NY, '01-12 06:10'));
    await w.push(piece, on(NY, '01-12 00:00'));
    expect(w.chat).toEqual([]);
    await w.tick(on(NY, '01-12 06:11'));
    expect(w.read('maya')).toEqual([`01-12 06:11 ${piece}`]);
  });

  it('8, 23: a client in a block does not stop the push for the others, and nobody is told', async () => {
    const { w, piece } = await sold({});
    w.hooks.send = (to) => to === 'maya' && blocked();
    jest.setSystemTime(on(NY, '01-12 15:00'));
    await w.push(piece, new Date());
    await w.tick(on(NY, '01-12 15:01'));
    expect([w.read('maya'), w.read('ben'), w.state(piece), w.told]).toEqual([
      [],
      [`01-12 12:00 ${piece}`],
      ['skipped', 'fired'],
      [],
    ]);
  });

  it('8 pin: any other piece goes by the moment the coach picked', async () => {
    const { w, piece } = await sold({ offset_days: 2 }, { asset_type: 'pdf' });
    jest.setSystemTime(on(NY, '01-12 10:00'));
    const picked = on(NY, '01-15 09:00');
    await w.push(piece, picked);
    expect(w.rows.map((r) => [r.fire_at, r.cadence_payload])).toEqual(
      Array(2).fill([picked, { offset_days: 2 }]),
    );
  });

  it('attack h: 60 clients in five zones, each at the hour of the picked day', async () => {
    const w = world();
    const five = [NY, LA, HONOLULU, PHOENIX, LONDON];
    const who = Array.from({ length: 60 }, (_, i) => `client-${i}`);
    for (const [i, id] of who.entries()) {
      w.zones[id] = five[i % 5];
      await w.buy(id, on(NY, '01-04 12:00'));
    }
    const piece = w.piece({ offset_days: 2, at: '18:30' });
    jest.setSystemTime(on(NY, '01-12 10:00'));
    await w.push(piece, on(NY, '01-15 09:00'));
    await w.until(END);
    expect(who.map((id) => w.read(id))).toEqual(who.map(() => [`01-15 18:30 ${piece}`]));
  });
});

describe('the gate', () => {
  it('9: a client who flew west gets it at its hour there; the row waits and nothing is spent', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.zones.maya = HONOLULU;
    jest.setSystemTime(on(NY, '01-05 09:00'));
    expect((await w.cron.runOnce()).claimed).toBe(0);
    expect(w.rows[0]).toMatchObject({
      ...{ status: 'pending', attempt_count: 0, locked_at: null },
      fire_at: on(HONOLULU, '01-05 09:00'),
    });
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-05 09:00 piece-1']);
  });

  it('9: a client who flew east gets it when it is due, also hours after that hour there', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.zones.maya = LONDON;
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-05 14:00 piece-1']);
  });

  it.each([
    ['05:00', ['01-05 05:00', '01-06 05:00', '01-07 10:00']],
    [undefined, ['01-05 09:00', '01-06 09:00', '01-07 14:00']],
    ['23:30', ['01-05 23:30', '01-06 23:30', '01-08 04:30']],
  ])('attack g: New York, Honolulu, then London, hour %s: each once', async (at, comes) => {
    const w = world();
    for (const offset_days of [1, 2, 3]) w.piece({ offset_days, ...(at && { at }) });
    await w.buy('maya', on(NY, '01-04 12:00'));
    const seen: string[] = [];
    const fly = async (zone: string, until: string) => {
      w.zones.maya = zone;
      const before = w.chat.length;
      await w.until(on(zone, until));
      seen.push(...w.chat.slice(before).map((m) => reads(m.at, zone)));
    };
    await fly(NY, '01-05 23:59');
    await fly(HONOLULU, '01-06 23:59');
    // Planned on New York's clock, so in London it comes five hours after its hour there.
    await fly(LONDON, '01-09 12:00');
    expect(seen).toEqual(comes);
  });

  it('10a: the coach has removed the piece: canceled, nobody gets it', async () => {
    const w = world();
    const piece = w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.pieces[0].removed_at = new Date();
    await w.until(END);
    expect([w.chat, w.state(piece), w.told]).toEqual([[], ['canceled'], []]);
  });

  it('10b: while the payment is in dispute it is left out; after a win the later days go on', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    w.piece({ offset_days: 2 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.purchases[0].status = 'disputed';
    await w.until(on(NY, '01-05 12:00'));
    w.purchases[0].status = 'paid';
    await w.until(END);
    expect([w.state('piece-1'), w.read('maya')]).toEqual([['skipped'], ['01-06 09:00 piece-2']]);
  });

  it('10c: up to 12 hours late it still comes; later never', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    w.piece({ offset_days: 1, at: '08:59' });
    await w.buy('maya', on(NY, '01-04 23:00'));
    await w.tick(on(NY, '01-05 21:00'));
    expect([w.read('maya'), w.state('piece-2')]).toEqual([['01-05 21:00 piece-1'], ['skipped']]);
  });

  it('10c pin: a row written today for a moment that is long past still comes (created_at counts)', async () => {
    const w = world();
    const piece = w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.rows[0].fire_at = on(NY, '01-04 00:00');
    w.rows[0].cadence_payload = { offset_days: 1 };
    await w.tick(on(NY, '01-05 09:00'));
    expect(w.state(piece)).toEqual(['delivered']);
  });

  it('10c, attack b: a plan locked for 20 days and then paid: no old text, the later ones on their day', async () => {
    const w = world();
    for (const offset_days of [2, 10, 30]) w.piece({ offset_days });
    w.piece({ offset_days: 10 }, { asset_type: 'pdf' });
    const id = await w.buy('maya', on(NY, '01-04 23:00'));
    await w.until(on(NY, '01-07 00:00'));
    Object.assign(w.purchases[0], { entitlement_active: false });
    await w.until(on(NY, '01-10 00:00'));
    jest.setSystemTime(on(NY, '01-27 15:00'));
    Object.assign(w.purchases[0], { entitlement_active: true });
    await w.entitled(id);
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-06 09:00 piece-1', '02-03 09:00 piece-3']);
    expect([w.state('piece-2'), w.state('piece-4')]).toEqual([['skipped'], ['fired']]);
  });

  it('10c: a text set free by a finished workout under the lock is old too when the plan is paid', async () => {
    const w = world();
    const piece = w.piece({}, { cadence_kind: 'on_completion' });
    const id = await w.buy('maya', on(NY, '01-04 23:00'));
    w.rows[0].fire_at = on(NY, '01-10 12:00');
    jest.setSystemTime(on(NY, '01-27 15:00'));
    await w.entitled(id);
    await w.until(END);
    expect([w.chat, w.state(piece)]).toEqual([[], ['skipped']]);
  });

  it.each([
    ['on a day', { offset_days: 6, at: '20:30' }],
    ['right away', {}],
  ])(
    '10d, attack i: a check-in %s is left out on a day the client has checked in',
    async (_when, p) => {
      const w = world();
      const over = { asset_id: 'check_in' };
      const [first, second] = [w.piece(p, over), w.piece(p, over)];
      // The date is the client's own: at 20:30 in New York it is the next day by UTC.
      w.hooks.send = () => w.checkIns.push({ user_id: 'maya', date: new Date(day) });
      const day = 'offset_days' in p ? '2027-01-10' : '2027-01-04';
      await w.buy('maya', on(NY, '01-04 20:30'));
      await w.until(END);
      expect([w.state(first), w.state(second), w.chat.length]).toEqual([
        ['delivered'],
        ['skipped'],
        1,
      ]);
    },
  );

  it('10d pin: a message is not a check-in and still comes', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    w.checkIns.push({ user_id: 'maya', date: new Date('2027-01-05') });
    await w.buy('maya', on(NY, '01-04 23:00'));
    await w.until(END);
    expect(w.chat).toHaveLength(1);
  });

  it('11: a row that was left out stays so when the purchase is told again', async () => {
    const w = world();
    const piece = w.piece();
    w.hooks.send = blocked;
    const id = await w.buy('maya', on(NY, '01-04 23:00')).catch(() => 'undone');
    await w.tick(on(NY, '01-04 23:01'));
    w.hooks.send = () => undefined;
    await w.entitled(id);
    expect([w.state(piece), w.chat]).toEqual([['skipped'], []]);
  });
});

describe('the words follow the coach', () => {
  it('17: who has not had it yet reads the new words; the day and the hour stay', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.pieces[0].display_caption = 'Hi {first_name}, new words.';
    w.pieces[0].cadence_payload = { offset_days: 5, at: '20:00' };
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-05 09:00 Hi Maya, new words.']);
  });

  it("17 pin: a piece whose row is gone from the table: the client's copy goes out", async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    w.pieces.length = 0;
    await w.until(END);
    expect(w.chat.map((m) => m.body)).toEqual(['piece-1']);
  });

  it('18: push to existing gives the new day and hour on each clock; one already past keeps its own', async () => {
    const w = world();
    w.piece({ offset_days: 9 });
    await w.buy('maya', on(NY, '01-01 12:00'));
    await w.buy('ben', on(NY, '01-04 12:00'));
    Object.assign(w.pieces[0], {
      ...{ display_caption: 'new', cadence_payload: { offset_days: 4, at: '18:30' } },
    });
    jest.setSystemTime(on(NY, '01-06 12:00'));
    await w.contents.pushToExisting('kim', 'pkg', 'piece-1', { push: true });
    expect(w.rows.map((r) => r.cadence_payload)).toEqual([
      { offset_days: 9, plan: { day1: '2027-01-01', on: '2027-01-10' } },
      { offset_days: 4, at: '18:30', plan: { day1: '2027-01-04', on: '2027-01-08' } },
    ]);
    await w.until(END);
    expect([w.read('maya'), w.read('ben')]).toEqual([['01-10 09:00 new'], ['01-08 18:30 new']]);
  });

  it('18: a text sent by hand keeps the day a person picked', async () => {
    const w = world();
    await w.buy('maya', on(NY, '01-04 12:00'));
    const piece = w.piece({ offset_days: 20 });
    jest.setSystemTime(on(NY, '01-06 12:00'));
    await w.push(piece, on(NY, '01-15 09:00'));
    await w.contents.pushToExisting('kim', 'pkg', piece, { push: true });
    await w.until(END);
    expect(w.read('maya')).toEqual([`01-15 09:00 ${piece}`]);
  });
});

describe('never a second Day 1', () => {
  it('19, attack c: a welcome added today does not reach a client who pays again after a lock; a workout does', async () => {
    const w = world();
    w.piece({ offset_days: 1 });
    const id = await w.buy('maya', on(NY, '01-04 12:00'));
    await w.until(on(NY, '03-01 00:00'));
    const added = [w.piece({ offset_days: 0 }), w.piece(), w.piece({}, { asset_type: 'pdf' })];
    jest.setSystemTime(on(NY, '03-05 12:00'));
    await w.entitled(id);
    await w.until(END);
    expect([w.read('maya'), added.map(w.state)]).toEqual([
      ['01-05 09:00 piece-1'],
      [[], [], ['fired']],
    ]);
  });

  it('19: also when the package was empty at the purchase', async () => {
    const w = world();
    const id = await w.buy('maya', on(NY, '01-04 12:00'));
    w.piece({ offset_days: 0 });
    await w.entitled(id);
    expect(w.rows).toEqual([]);
  });

  it('20: a package bought a second time does not welcome twice, "Right away" too', async () => {
    const w = world();
    const [now, day] = [w.piece(), w.piece({ offset_days: 1 })];
    await w.buy('maya', on(NY, '01-04 12:00'));
    await w.until(END);
    await w.buy('maya', on(NY, '12-31 13:00'));
    await w.buy('ana', on(NY, '12-31 13:00'));
    expect([w.read('maya'), w.state(now), w.state(day)]).toEqual([
      ['01-04 12:00 piece-1', '01-05 09:00 piece-2'],
      ['fired', 'fired'],
      ['delivered', 'pending'],
    ]);
  });
});

describe('who gets nothing', () => {
  it.each([
    ['there is a block', blocked],
    [
      'the client has left (404 of the chat)',
      () => {
        throw new NotFoundException('Client not found');
      },
    ],
    [
      'the client has left (out of scope)',
      () => {
        throw new SubCoachOutOfScopeError('kim', 'maya');
      },
    ],
  ])('23: %s: skipped at once, and the coach is told nothing', async (_why, refuses) => {
    const w = world();
    const piece = w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 23:00'));
    let tries = 0;
    w.hooks.send = () => {
      tries += 1;
      refuses();
    };
    await w.until(END);
    expect([w.state(piece), tries, w.told]).toEqual([['skipped'], 1, []]);
  });

  it('23 pin: any other error is tried again', async () => {
    const w = world();
    const piece = w.piece({ offset_days: 1 });
    await w.buy('maya', on(NY, '01-04 09:00'));
    w.hooks.send = () => {
      throw new Error('the chat is down');
    };
    await w.tick(on(NY, '01-05 09:00'));
    expect([w.state(piece), w.rows[0].attempt_count]).toEqual([['pending'], 1]);
  });

  it('24: a block never undoes a purchase; the message is skipped by the next tick', async () => {
    const w = world();
    const piece = w.piece();
    w.hooks.send = blocked;
    const bought = await w.buy('maya', on(NY, '01-04 23:00')).then(
      () => 'stands',
      () => 'undone',
    );
    await w.tick(on(NY, '01-04 23:01'));
    expect([bought, w.state(piece), w.told]).toEqual(['stands', ['skipped'], []]);
  });

  it.each([
    ['another refusal', new ForbiddenException('no')],
    ['a client out of scope', new SubCoachOutOfScopeError('kim', 'maya')],
    ['a chat that is down', new Error('down')],
  ])('24 pin: %s still undoes it', async (_what, err) => {
    const w = world();
    w.piece();
    w.hooks.send = () => {
      throw err;
    };
    await expect(w.buy('maya', on(NY, '01-04 23:00'))).rejects.toBe(err);
  });
});

describe('LO round 1, #1430', () => {
  it.each([
    ['by its midnight, as the app in the store sends a picked day', '00:00'],
    ['pin: by nine in the morning, as the phone of #1273 sends it', '09:00'],
  ])('B1: Friday picked in New York %s: every client gets it on Friday', async (_how, picked) => {
    const w = world();
    const chicago = 'America/Chicago';
    Object.assign(w.zones, { cal: chicago, hana: HONOLULU, kim: NY });
    const all = ['maya', 'cal', 'ben', 'hana'];
    for (const who of all) await w.buy(who, on(NY, '01-04 12:00'));
    const piece = w.piece({ offset_days: 2 });
    jest.setSystemTime(on(NY, '01-12 10:00'));
    await w.push(piece, on(NY, `01-15 ${picked}`));
    await w.until(END);
    expect(all.map((who) => w.read(who))).toEqual(all.map(() => [`01-15 09:00 ${piece}`]));
  });

  it('B2: joined by the code of the coach or bought from the web link, so no zone yet: 18:30 is 18:30 on the clock of the client, not of Los Angeles', async () => {
    const w = world();
    // The free package of a code is given inside the sign-up (invite-codes.service.ts:1231), before the phone can say
    // its zone. Sign-up writes no zone into the profile of a coach and no route does; the phone of Kim has said it.
    Object.assign(w.zones, { maya: null, kim: NY, profile: null });
    w.piece({ offset_days: 2, at: '18:30' });
    await w.buy('maya', on(NY, '01-04 10:00'));
    w.zones.maya = NY;
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-06 18:30 piece-1']);
  });
});

describe('fix round 1 of #1430', () => {
  describe('1: the day a coach picks by hand is read on the clock of that coach', () => {
    it.each(['00:00', '09:00'])(
      '1 pin: Kim in Los Angeles picks Friday by its %s: Maya in New York gets it on Friday at 18:30',
      async (picked) => {
        const w = world();
        w.zones.kim = LA;
        await w.buy('maya', on(NY, '01-04 12:00'));
        const piece = w.piece({ offset_days: 2, at: '18:30' });
        jest.setSystemTime(on(LA, '01-12 22:00'));
        await w.push(piece, on(LA, `01-15 ${picked}`));
        await w.until(END);
        expect(w.read('maya')).toEqual([`01-15 18:30 ${piece}`]);
      },
    );

    it('1: "Right away" for tomorrow by its midnight in New York: tomorrow at 9:00 in Los Angeles too', async () => {
      const w = world();
      w.zones.kim = NY;
      for (const who of ['maya', 'ben']) await w.buy(who, on(NY, '01-04 12:00'));
      const piece = w.piece();
      jest.setSystemTime(on(NY, '01-12 15:00'));
      await w.push(piece, on(NY, '01-13 00:00'));
      expect(w.chat).toEqual([]);
      await w.until(END);
      const comes = [`01-13 09:00 ${piece}`];
      expect([w.read('maya'), w.read('ben')]).toEqual([comes, comes]);
    });

    it("1: a coach of Kim's team presses: the day on that one's own phone", async () => {
      const w = world();
      Object.assign(w.zones, { kim: LA, sam: NY });
      await w.buy('ben', on(NY, '01-04 12:00'));
      const piece = w.piece({ offset_days: 2 });
      jest.setSystemTime(on(NY, '01-12 10:00'));
      await w.push(piece, on(NY, '01-15 00:00'), 'sam');
      await w.until(END);
      expect(w.read('ben')).toEqual([`01-15 09:00 ${piece}`]);
    });

    it.each(['01-12 00:00', '01-12 09:00', '01-12 22:30'])(
      '1: "Right away" for today (Kim in Los Angeles at 22:30, picked %s) goes out now; the row has the date of the client',
      async (picked) => {
        const w = world();
        w.zones.kim = LA;
        for (const who of ['maya', 'ben']) await w.buy(who, on(NY, '01-04 12:00'));
        const piece = w.piece();
        jest.setSystemTime(on(LA, '01-12 22:30'));
        await w.push(piece, on(LA, picked));
        expect([w.read('maya'), w.read('ben')]).toEqual([
          [`01-13 01:30 ${piece}`],
          [`01-12 22:30 ${piece}`],
        ]);
        expect(w.rows.map((r) => r.cadence_payload.plan.on)).toEqual(['2027-01-13', '2027-01-12']);
      },
    );

    it('1: "Right away" for today at 1:30 in New York goes out now in Los Angeles too, where it is still yesterday', async () => {
      const w = world();
      w.zones.kim = NY;
      await w.buy('ben', on(NY, '01-04 12:00'));
      const piece = w.piece();
      jest.setSystemTime(on(NY, '01-13 01:30'));
      await w.push(piece, on(NY, '01-13 00:00'));
      expect(w.read('ben')).toEqual([`01-12 22:30 ${piece}`]);
    });

    it('1 pin: "Right away" for today, early, by nine in the morning as #1273 sends it: now', async () => {
      const w = world();
      w.zones.kim = NY;
      await w.buy('maya', on(NY, '01-04 12:00'));
      const piece = w.piece();
      jest.setSystemTime(on(NY, '01-12 06:10'));
      await w.push(piece, on(NY, '01-12 09:00'));
      expect(w.read('maya')).toEqual([`01-12 06:10 ${piece}`]);
    });
  });

  describe('2 and 3: a client whose own zone is not known at the purchase', () => {
    /** Kim's profile has no zone, as after a sign-up; the phone of Kim has given one, or none. */
    const joined = (kim: string | null) => {
      const w = world();
      Object.assign(w.zones, { maya: null, kim, profile: null });
      return w;
    };

    it.each([
      [LA, NY],
      [NY, NY],
      [NY, LA],
      [HONOLULU, NY],
      [LA, HONOLULU],
      [null, NY],
    ])(
      '3: coach in %s, client in %s, zone given an hour later: 5:00 and 18:30 there',
      async (kim, own) => {
        const w = joined(kim);
        w.piece({ offset_days: 1, at: '05:00' });
        w.piece({ offset_days: 2, at: '18:30' });
        const bought = on(own, '01-04 12:00');
        await w.buy('maya', bought);
        await w.tick(new Date(bought.getTime() + 3_600_000));
        w.zones.maya = own;
        await w.until(END);
        expect(w.read('maya')).toEqual(['01-05 05:00 piece-1', '01-06 18:30 piece-2']);
        expect(w.rows.map((r) => r.attempt_count)).toEqual([1, 1]);
      },
    );

    it.each([
      [LA, LA],
      [HONOLULU, HONOLULU],
      [NY, NY],
      [null, LA],
    ])(
      '2, 3: coach in %s, the client never gives a zone: the hour in %s, once',
      async (kim, zone) => {
        const w = joined(kim);
        w.piece({ offset_days: 1, at: '05:00' });
        w.piece({ release_at: on(zone, '01-08 09:00').toISOString(), at: '18:30' });
        w.piece({ offset_days: 1 }, { asset_type: 'pdf' });
        await w.buy('maya', on(zone, '01-04 23:00'));
        expect(w.due('piece-3', zone)).toEqual(['01-05 00:00']);
        await w.until(END);
        expect(w.read('maya', zone)).toEqual(['01-05 05:00 piece-1', '01-08 18:30 piece-2']);
      },
    );

    it('3: sent by hand to a client who never gives a zone: the hour in the zone of the coach', async () => {
      const w = joined(LA);
      await w.buy('maya', on(LA, '01-04 12:00'));
      const piece = w.piece({ offset_days: 1, at: '05:00' });
      jest.setSystemTime(on(LA, '01-12 16:00'));
      await w.push(piece, on(LA, '01-15 00:00'));
      await w.until(END);
      expect(w.read('maya')).toEqual([`01-15 05:00 ${piece}`]);
    });

    it('3 pin: a client whose zone is known is planned at the hour itself, not early', async () => {
      const w = world();
      const piece = w.piece({ offset_days: 1, at: '05:00' });
      await w.buy('ben', on(LA, '01-04 12:00'));
      expect(w.due(piece, LA)).toEqual(['01-05 05:00']);
    });

    it('3: a check-in held twice: no zone yet, then Honolulu', async () => {
      const w = joined(LA);
      const piece = w.piece({ offset_days: 6, at: '05:00' }, { asset_id: 'check_in' });
      await w.buy('maya', on(LA, '01-04 12:00'));
      expect(w.due(piece, NY)).toEqual(['01-10 05:00']);
      await w.tick(on(NY, '01-10 05:00'));
      expect(w.due(piece, LA)).toEqual(['01-10 05:00']);
      w.zones.maya = HONOLULU;
      await w.tick(on(LA, '01-10 05:00'));
      expect([w.due(piece, HONOLULU), w.chat]).toEqual([['01-10 05:00'], []]);
      await w.until(END);
      expect([w.read('maya'), w.rows[0].attempt_count]).toEqual([[`01-10 05:00 ${piece}`], 1]);
    });

    it('3: sent by hand and pushed to existing, before the client has given a zone: the hour there too', async () => {
      const w = joined(LA);
      const first = w.piece({ offset_days: 20 });
      await w.buy('maya', on(LA, '01-04 12:00'));
      const byHand = w.piece({ offset_days: 1, at: '05:00' });
      w.pieces[0].cadence_payload = { offset_days: 9, at: '18:30' };
      // 16:00 in Los Angeles: 18:30 of today is over in New York and still ahead in Los Angeles.
      jest.setSystemTime(on(LA, '01-12 16:00'));
      await w.push(byHand, on(LA, '01-15 00:00'));
      await w.contents.pushToExisting('kim', 'pkg', first, { push: true });
      w.pieces[0].cadence_payload = { offset_days: 8, at: '18:30' };
      await w.contents.pushToExisting('kim', 'pkg', first, { push: true });
      expect(w.rows[0].cadence_payload.plan.on).toBe('2027-01-12');
      await w.until(on(LA, '01-12 23:00'));
      expect(w.read('maya')).toEqual([`01-12 18:30 ${first}`]);
      w.zones.maya = NY;
      await w.until(END);
      expect(w.chat.map((m) => reads(m.at, NY)).slice(1)).toEqual(['01-15 05:00']);
    });
  });

  it.each([
    ['the coach is known, in Los Angeles', LA],
    ['nobody else is known', null],
  ])(
    '4: the read of the client fails once at the gate, %s: it goes out at its planned hour',
    async (_what, kim) => {
      const w = world();
      w.zones.kim = kim;
      w.piece({ offset_days: 1 });
      await w.buy('maya', on(NY, '01-04 23:00'));
      let failed = 0;
      w.hooks.zone = (whose) => {
        if (whose !== 'maya' || failed++) return;
        throw new Error('the database is away');
      };
      await w.tick(on(NY, '01-05 09:00'));
      expect([failed, w.read('maya')]).toEqual([1, ['01-05 09:00 piece-1']]);
    },
  );

  it.each([
    ['took it', { status: 'dispatching' }],
    ['canceled it', { status: 'canceled' }],
    ['moved it', { fire_at: on(NY, '01-09 09:00') }],
  ])(
    '5 pin: the gate moves only the row it read: another server %s meanwhile',
    async (_what, meanwhile) => {
      const w = world();
      w.piece({ offset_days: 1 });
      await w.buy('maya', on(NY, '01-04 23:00'));
      w.zones.maya = HONOLULU;
      w.hooks.zone = () => Object.assign(w.rows[0], meanwhile);
      await w.tick(on(NY, '01-05 09:00'));
      expect(w.rows[0]).toMatchObject({ fire_at: on(NY, '01-05 09:00'), ...meanwhile });
      expect(w.chat).toEqual([]);
    },
  );
});

// MSG-TIME-BE, the owner: "i want to be able to say have this message send 15 minutes AFTER they purchase".
describe('so many minutes after the purchase', () => {
  const relative = { cadence_kind: 'relative_to_purchase' };
  const CHECK = { asset_id: 'check_in', ...relative };
  const plus = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000);

  it.each([
    ['in New York at noon', NY, '01-04 12:00', '01-04 12:15'],
    [
      'in New York at 23:50, over midnight and in the quiet hours',
      NY,
      '01-04 23:50',
      '01-05 00:05',
    ],
    ['with no zone known yet', null, '01-04 12:00', '01-04 09:15'],
  ])('a message waits 15 minutes, not one less: %s', async (_where, zone, bought, comes) => {
    const w = world();
    w.zones.maya = zone;
    const piece = w.piece({ after_minutes: 15 }, relative);
    const at = on(NY, bought);
    await w.buy('maya', at);
    for (const minute of [0, 1, 14]) await w.tick(plus(at, minute));
    expect([w.chat, w.rows.map((r) => r.cadence_payload)]).toEqual([[], [{ after_minutes: 15 }]]);
    // The phone gives its zone while the message waits: it stays 15 minutes.
    w.zones.maya = zone ?? HONOLULU;
    await w.tick(plus(at, 15));
    await w.tick(plus(at, 16));
    expect(w.read('maya', zone ?? LA)).toEqual([`${comes} ${piece}`]);
  });

  it('two messages and a check-in, each at its minute', async () => {
    const w = world();
    w.piece({ after_minutes: 1440 }, relative);
    w.piece({ after_minutes: 1 }, relative);
    w.piece({ after_minutes: 60 }, CHECK);
    await w.buy('maya', on(NY, '01-04 12:00'));
    await w.until(END);
    expect(w.read('maya')).toEqual([
      '01-04 12:01 piece-2',
      '01-04 13:00 piece-3',
      '01-05 12:00 piece-1',
    ]);
  });

  it('a payload without a day is never read as Day 1', async () => {
    const w = world();
    w.piece({}, relative);
    await w.buy('maya', on(NY, '01-04 08:00'));
    await w.until(END);
    expect(w.chat).toEqual([]);
  });

  describe('added later, given by hand to who has the package', () => {
    it.each([
      ['for today, the minutes are over: within a minute', '01-12 00:00', '01-12 10:00'],
      [
        'for Friday: at 9:00 where the client is, as a message without an hour',
        '01-15 09:00',
        '01-15 09:00',
      ],
    ])('%s', async (_what, picked, comes) => {
      const w = world();
      await w.buy('maya', on(NY, '01-04 12:00'));
      const piece = w.piece({ after_minutes: 15 }, relative);
      jest.setSystemTime(on(NY, '01-12 10:00'));
      await w.push(piece, on(NY, picked));
      await w.until(END);
      expect(w.read('maya')).toEqual([`${comes} ${piece}`]);
    });

    it('for today, bought five minutes ago: when the 15 are over', async () => {
      const w = world();
      await w.buy('maya', on(NY, '01-04 12:00'));
      const piece = w.piece({ after_minutes: 15 }, relative);
      jest.setSystemTime(on(NY, '01-04 12:05'));
      await w.push(piece, on(NY, '01-04 00:00'));
      await w.until(END);
      expect(w.read('maya')).toEqual([`01-04 12:15 ${piece}`]);
    });
  });

  it('push to existing: who still can get it at the new minute does, who is past it keeps the day', async () => {
    const w = world();
    w.piece({ offset_days: 2 });
    await w.buy('maya', on(NY, '01-04 12:00'));
    await w.buy('ana', on(NY, '01-05 11:30'));
    Object.assign(w.pieces[0], { cadence_payload: { after_minutes: 45 }, display_caption: 'new' });
    jest.setSystemTime(on(NY, '01-05 12:00'));
    for (let i = 0; i < 2; i++)
      await w.contents.pushToExisting('kim', 'pkg', 'piece-1', { push: true });
    await w.until(END);
    expect([w.read('maya'), w.read('ana')]).toEqual([['01-06 09:00 new'], ['01-05 12:15 new']]);
  });

  it('push to existing: the minutes run from the payment, not from the open checkout', async () => {
    const w = world();
    w.piece({ after_minutes: 60 }, relative);
    await w.buy('maya', on(NY, '01-04 12:00'), {
      created_at: on(NY, '01-04 11:40'),
      fanout: { created_at: on(NY, '01-04 12:00') },
    });
    w.pieces[0].cadence_payload = { after_minutes: 15 };
    jest.setSystemTime(on(NY, '01-04 12:05'));
    await w.contents.pushToExisting('kim', 'pkg', 'piece-1', { push: true });
    await w.until(END);
    expect(w.read('maya')).toEqual(['01-04 12:15 piece-1']);
  });

  describe('what a coach may write', () => {
    const both = async (piece: Row, cadence_payload: Row) => {
      const w = world();
      Object.assign(w.contents, { assertAssetOwnedByCoach: async () => undefined });
      const id = w.piece({}, piece);
      const body = { ...piece, ...relative, cadence_payload, display_caption: 'Hi.' };
      const answer = (call: Promise<unknown>) =>
        call.then(
          (saved) => (saved as Row).cadence_payload,
          (e: { getResponse?: () => Row }) => {
            const { error, message } = e.getResponse?.() ?? { error: String(e) };
            return `${error}: ${message}`;
          },
        );
      return [
        await answer(w.contents.attach('kim', 'kim', 'pkg', body)),
        await answer(w.contents.patch('kim', 'pkg', id, { ...relative, cadence_payload })),
      ];
    };
    const MESSAGE = { asset_type: 'auto_message', asset_id: 'message' };
    const ASKS = { ask: ['mood'], own: [] };

    it.each([
      [MESSAGE, { after_minutes: 1 }],
      [MESSAGE, { after_minutes: 1440 }],
      [
        { ...MESSAGE, asset_id: 'check_in' },
        { after_minutes: 15, check_in: ASKS },
      ],
    ])('%j: %j is saved as it is', async (piece, payload) => {
      expect(await both(piece, payload)).toEqual([payload, payload]);
    });

    const RANGE = 'Pick from 1 minute to 24 hours.';
    const ALONE =
      'This goes out some minutes after the client joins. Update the app to change this message.';
    it.each([
      [MESSAGE, { after_minutes: 0 }, RANGE],
      [MESSAGE, { after_minutes: 1441 }, RANGE],
      [MESSAGE, { after_minutes: 1.5 }, RANGE],
      [MESSAGE, { after_minutes: '15' }, RANGE],
      [MESSAGE, { after_minutes: 15, offset_days: 2 }, ALONE],
      [MESSAGE, { after_minutes: 15, at: '09:00' }, ALONE],
      [
        { asset_type: 'workout_plan', asset_id: 'x' },
        { after_minutes: 15 },
        'Only messages and check-ins can wait some minutes.',
      ],
    ])('%j: %j is refused', async (piece, payload, words) => {
      const refused = `CADENCE_INVALID: ${words}`;
      expect(await both(piece, payload)).toEqual([refused, refused]);
    });

    it('neither a day nor minutes is refused, and minutes on Right away', async () => {
      const w = world();
      const id = w.piece();
      for (const body of [
        { ...relative, cadence_payload: {} },
        { ...relative, cadence_payload: { at: '09:00' } },
        { cadence_kind: 'immediate', cadence_payload: { after_minutes: 15 } },
      ])
        await expect(w.contents.patch('kim', 'pkg', id, body)).rejects.toMatchObject({
          response: { error: 'CADENCE_INVALID' },
        });
    });

    it('the list says that this server can do it', async () => {
      const controller = new CoachPackageContentsController(
        stub({ resolveEffectiveCoachId: async () => 'kim' }),
        stub({ listForPackage: async () => [] }),
        stub({}),
      );
      expect(await controller.list(stub({ user: { id: 'kim' } }), 'pkg')).toEqual({
        contents: [],
        after_minutes: { min: 1, max: 1440 },
      });
    });
  });
});
