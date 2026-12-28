/**
 * PACKAGE-REPEATS-BE: the coach decides how often a message or a check-in of a package goes out and until when,
 * changes it for the clients who are under way, and pauses it. The real fan-out, dispatcher, push service, contents
 * service, registry and message resolver run on the stand-in of ./support/package-world. Coach Kim and the clients
 * Maya, Ben and Ana are made up. The number in a name is the point of the job it holds. "pin:" cases are green on
 * main and must stay green; the others are red there. 2027-01-04 is a Monday.
 */
import { ForbiddenException } from '@nestjs/common';
import { PushRequestSchema } from '../src/packages/package-contents.dto';
import { HONOLULU, LA, NY, on, type Row, world } from './support/package-world';
import { stub } from './utils/trial-fakes';

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
});
afterEach(() => jest.useRealTimers());

type World = ReturnType<typeof world>;
const weekly = (every_weeks: number, ...weekdays: number[]) => ({ weekdays, every_weeks });
const daily = { offset_days: 0, repeat: { every_days: 1 } };
const JOIN = on(NY, '01-04 23:00');
/** Maya joins on Monday at 23:00 in New York; the package has this one text. */
const joined = async (payload: Row, over: Row = {}, at = JOIN) => {
  const w = world();
  w.piece(payload, over);
  await w.buy('maya', at);
  return w;
};
const last = <T>(all: T[]) => all[all.length - 1];
const plans = (w: World) => w.rows.map((r) => r.cadence_payload.plan);
const waiting = (w: World, who = 'buy-1') =>
  w.rows.filter((r) => r.client_purchase_id === who && r.status === 'pending').length;

describe('how often, and until when', () => {
  it('1, 2, check 1: every Monday and Thursday at 7:00, joined on a Monday at 23:00', async () => {
    const w = await joined({ offset_days: 0, at: '07:00', repeat: weekly(1, 1, 4) });
    await w.until(on(NY, '01-22 12:00'));
    expect(w.read('maya')).toEqual(
      ['01-07', '01-11', '01-14', '01-18', '01-21'].map((day) => `${day} 07:00 piece-1`),
    );
  });

  it('2: joined at 23:00 the text of 7:00 waits for the next morning; the row says which one it is', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    expect([w.due('piece-1'), plans(w)]).toEqual([
      ['01-05 07:00'],
      [{ day1: '2027-01-04', on: '2027-01-05', n: 1 }],
    ]);
  });

  it('2: bought in the evening before the client gave a zone: the hour that had gone by there is not made up', async () => {
    const w = world();
    w.zones.ana = null;
    w.piece({ ...daily, at: '21:00' });
    // 23:00 in New York; the best guess is Los Angeles, where it is 20:00.
    await w.buy('ana', JOIN);
    expect(w.due('piece-1', LA)).toEqual(['01-04 20:00']);
    w.zones.ana = NY;
    await w.until(on(NY, '01-06 22:00'));
    expect(w.read('ana')).toEqual(['01-05 21:00 piece-1', '01-06 21:00 piece-1']);
  });

  it('2 pin: a text that goes once keeps its rule: on Day 1 with its hour gone it goes at once', async () => {
    const w = await joined({ offset_days: 0, at: '07:00' });
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya')).toEqual(['01-04 23:00 piece-1']);
  });

  it('3, check 2: every 3 days, after 5 times: five, then no more', async () => {
    const w = await joined({ offset_days: 1, repeat: { every_days: 3 }, ends: { times: 5 } });
    await w.until(on(NY, '12-31 12:00'));
    const days = ['01-05', '01-08', '01-11', '01-14', '01-17'];
    expect(w.read('maya')).toEqual(days.map((day) => `${day} 09:00 piece-1`));
    expect(w.state('piece-1')).toEqual(Array(5).fill('delivered'));
  });

  it('3: one that was left out counts too: checked in already on the second of three days', async () => {
    const over = { asset_id: 'check_in' };
    const w = await joined({ ...daily, offset_days: 1, ends: { times: 3 } }, over);
    w.checkIns.push({ user_id: 'maya', date: new Date('2027-01-06') });
    await w.until(on(NY, '12-31 12:00'));
    expect(w.read('maya')).toEqual(['01-05 09:00 piece-1', '01-07 09:00 piece-1']);
    expect(w.state('piece-1')).toEqual(['delivered', 'skipped', 'delivered']);
  });

  it.each<[string, Row, string]>([
    ['Day 4', { ...daily, at: '21:00', ends: { offset_days: 3 } }, '01-07'],
    [
      'a date',
      {
        ...{ release_at: on(NY, '01-05 09:00').toISOString(), at: '21:00' },
        ...{ repeat: { every_days: 1 }, ends: { date: '2027-01-07' } },
      },
      '01-07',
    ],
  ])('3: %s is the last day that still gets one', async (_name, payload, end) => {
    const w = await joined(payload);
    await w.until(on(NY, '12-31 12:00'));
    expect(last(w.read('maya'))).toBe(`${end} 21:00 piece-1`);
    expect(w.chat).toHaveLength(3);
  });

  it('1: on a date everybody has the same days; who joins later starts at the next one', async () => {
    const w = await joined({
      ...{ release_at: on(NY, '01-05 09:00').toISOString(), repeat: { every_days: 3 } },
    });
    await w.until(on(NY, '01-09 12:00'));
    await w.buy('ben', on(NY, '01-09 12:00'));
    await w.until(on(LA, '01-14 12:00'));
    expect([w.read('maya'), w.read('ben')].map((all) => all.map((m) => m.slice(0, 11)))).toEqual([
      ['01-05 09:00', '01-08 09:00', '01-11 09:00', '01-14 09:00'],
      ['01-11 09:00', '01-14 09:00'],
    ]);
  });
});

describe('the next one', () => {
  it('5: it is written with the take, in one transaction, before the message leaves', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.writes.length = w.events.length = 0;
    await w.tick(on(NY, '01-05 07:00'));
    expect(w.writes).toEqual(['dispatching row-1', 'new row-2', 'delivered row-1']);
    expect(w.events.filter((e) => e !== 'zone')).toEqual(['begin', 'commit']);
    expect(w.rows[1]).toMatchObject({
      ...{ push_seq: 1, status: 'pending', fire_at: on(NY, '01-06 07:00') },
      cadence_payload: {
        ...daily,
        at: '07:00',
        plan: { day1: '2027-01-04', on: '2027-01-06', n: 2 },
      },
    });
  });

  it('5: it carries the words, the piece and the settings as they are now', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    Object.assign(w.pieces[0], { display_title: 'New', display_caption: 'new words' });
    w.pieces[0].cadence_payload = { ...daily, at: '07:00', paused: true };
    await w.tick(on(NY, '01-05 07:00'));
    expect(w.rows[1]).toMatchObject({
      ...{ display_title: 'New', display_caption: 'new words', asset_id: 'message' },
      ...{ asset_type: 'auto_message', cadence_kind: 'relative_to_purchase' },
      cadence_payload: { paused: true, plan: { n: 2 } },
    });
  });

  it.each([
    ['a text that goes once', { offset_days: 1 }, {}],
    ['another piece', { offset_days: 1 }, { asset_type: 'pdf' }],
  ])('5 pin: %s opens no transaction and makes no next one', async (_name, payload, over) => {
    const w = await joined(payload, over);
    w.events.length = 0;
    await w.until(on(NY, '02-01 00:00'));
    expect([w.events.includes('begin'), w.rows.length]).toEqual([false, 1]);
  });

  it('5, attack a: the server dies between the take and the send: one message and one next row', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    const dispatch = jest
      .spyOn(stub<{ dispatch(): Promise<string> }>(w.cron), 'dispatch')
      .mockRejectedValueOnce(new Error('killed'));
    await w.tick(on(NY, '01-05 07:00'));
    expect(w.state('piece-1')).toEqual(['dispatching', 'pending']);
    dispatch.mockRestore();
    for (const minute of ['07:16', '07:32', '07:48']) await w.tick(on(NY, `01-05 ${minute}`));
    expect([w.state('piece-1'), w.chat.length]).toEqual([['delivered', 'pending'], 1]);
  });

  it('5, attack a: the server dies between the send and the settle: the client reads one message', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    const table = (w.db as Row).scheduledDrop;
    const update = table.updateMany;
    table.updateMany = async (args: Row) => {
      if (args.data.status !== 'delivered') return update(args);
      throw new Error('killed');
    };
    // The settle and the failure path both fail: the row stays as it was taken.
    const failed = jest
      .spyOn(stub<{ handleDispatchFailure(): Promise<string> }>(w.cron), 'handleDispatchFailure')
      .mockRejectedValueOnce(new Error('killed'));
    await w.tick(on(NY, '01-05 07:00'));
    table.updateMany = update;
    failed.mockRestore();
    for (const minute of ['07:16', '07:32']) await w.tick(on(NY, `01-05 ${minute}`));
    expect([w.state('piece-1'), w.chat.length]).toEqual([['delivered', 'pending'], 1]);
  });

  it('5: a second and a third try make no second next row', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    let left = 2;
    w.hooks.send = () => {
      if (left-- > 0) throw new Error('the chat is down');
    };
    await w.tick(on(NY, '01-05 07:00'));
    await w.tick(on(NY, '01-05 09:00'));
    await w.tick(on(NY, '01-05 11:00'));
    expect([w.state('piece-1'), w.chat.length]).toEqual([['delivered', 'pending'], 1]);
  });

  it('5: when the next row cannot be written the take is undone too, and made again a minute later', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    const table = (w.db as Row).scheduledDrop;
    const createMany = table.createMany;
    table.createMany = async () => {
      throw new Error('the database is gone');
    };
    await w.tick(on(NY, '01-05 07:00'));
    expect(w.state('piece-1')).toEqual(['pending']);
    table.createMany = createMany;
    await w.tick(on(NY, '01-05 07:01'));
    expect(w.state('piece-1')).toEqual(['delivered', 'pending']);
  });

  it('5: when all is settled exactly one waits, day after day', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    for (let day = 5; day < 25; day += 1) {
      await w.until(on(NY, `01-${String(day).padStart(2, '0')} 12:00`));
      expect(waiting(w)).toBe(1);
    }
    expect(w.chat).toHaveLength(20);
  });

  it('6: a row that only moves, the client flew west, makes no next one', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.zones.maya = HONOLULU;
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.rows.length, w.due('piece-1', HONOLULU), w.chat]).toEqual([1, ['01-05 07:00'], []]);
    await w.until(on(HONOLULU, '01-07 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 11))).toEqual([
      '01-05 07:00',
      '01-06 07:00',
      '01-07 07:00',
    ]);
  });
});

describe('when there is no next one', () => {
  it('7: the coach has removed it: the waiting one is canceled and none is made', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    w.pieces[0].removed_at = new Date();
    await w.until(on(NY, '02-01 00:00'));
    expect(w.state('piece-1')).toEqual(['delivered', 'delivered', 'canceled']);
  });

  it('7 pin: the purchase is refunded and its waiting row was left: canceled, and none is made', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    Object.assign(w.purchases[0], { status: 'refunded', entitlement_active: false });
    await w.until(on(NY, '02-01 00:00'));
    expect([w.state('piece-1'), w.chat]).toEqual([['canceled'], []]);
  });

  it('8: the plan ends in the second of the take: it is not taken, and no next one is written', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.hooks.locked = () => (w.purchases[0].entitlement_active = false);
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.state('piece-1'), w.chat]).toEqual([['pending'], []]);
  });

  it('8: an account is being deleted in the second of the take: it is not taken, and no next one is written', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.hooks.leaving = () => true;
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.state('piece-1'), w.chat]).toEqual([['pending'], []]);
  });

  it('7: the money goes back in the second of the take: it is canceled, and no next one is written', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.hooks.locked = () =>
      Object.assign(w.purchases[0], { status: 'refunded', entitlement_active: false });
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.state('piece-1'), w.chat]).toEqual([['canceled'], []]);
  });

  it('8, check 9: a refund cancels the waiting one with the rest, and nothing brings it back', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    Object.assign(w.purchases[0], { status: 'refunded', entitlement_active: false });
    await w.fanout.cancelPendingForPurchase('buy-1', 'refund');
    await w.entitled('buy-1');
    await w.until(on(NY, '12-31 12:00'));
    expect(w.state('piece-1')).toEqual(['delivered', 'delivered', 'canceled']);
  });

  it('8, attack b, check 8: locked for 20 days and then paid: nothing old, one new, the number as the rule says', async () => {
    const w = await joined({ ...daily, at: '07:00', ends: { times: 30 } });
    await w.until(on(NY, '01-06 12:00'));
    w.purchases[0].entitlement_active = false;
    await w.until(on(NY, '01-26 12:00'));
    jest.setSystemTime(on(NY, '01-26 20:00'));
    w.purchases[0].entitlement_active = true;
    await w.entitled('buy-1');
    await w.until(on(NY, '01-27 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-05', '01-06', '01-27']);
    expect(w.state('piece-1')).toEqual([
      'delivered',
      'delivered',
      'skipped',
      'delivered',
      'pending',
    ]);
    // 01-05 was number 1, so 01-27 is number 23 and the last one, number 30, comes on 02-03.
    expect(plans(w).map((p) => p.n)).toEqual([1, 2, 3, 23, 24]);
    await w.until(on(NY, '12-31 12:00'));
    expect(last(w.read('maya'))).toBe('02-03 07:00 piece-1');
  });
});

describe('a change reaches the clients who are under way', () => {
  const change = async (from: Row, at: string, to: Row, end = '01-31 00:00') => {
    const w = await joined(from);
    await w.until(on(NY, at));
    await w.change('piece-1', to, on(NY, at));
    await w.until(on(NY, end));
    return w;
  };

  it('9b, check 3: from 7:00 to 6:30: the next one comes at 6:30, once a day', async () => {
    const w = await change(
      { ...daily, at: '07:00' },
      '01-06 12:00',
      { ...daily, at: '06:30' },
      '01-08 12:00',
    );
    expect(w.read('maya')).toEqual([
      '01-05 07:00 piece-1',
      '01-06 07:00 piece-1',
      '01-07 06:30 piece-1',
      '01-08 06:30 piece-1',
    ]);
    // The copy of the row carries the new settings, and it is still number 3.
    expect(w.rows[2].cadence_payload).toEqual({
      ...{ ...daily, at: '06:30' },
      plan: { day1: '2027-01-04', on: '2027-01-07', n: 3 },
    });
  });

  it('9b: to an hour later on a day that has had one: not a second one that day', async () => {
    const w = await change(
      { ...daily, at: '07:00' },
      '01-06 12:00',
      { ...daily, at: '18:00' },
      '01-07 20:00',
    );
    expect(w.read('maya').slice(1)).toEqual(['01-06 07:00 piece-1', '01-07 18:00 piece-1']);
  });

  it('9b: another rhythm: the first of its dates whose hour is ahead', async () => {
    const w = await change(
      { offset_days: 0, at: '07:00', repeat: { every_days: 7 } },
      '01-12 12:00',
      { offset_days: 0, at: '07:00', repeat: weekly(1, 1, 4) },
      '01-19 00:00',
    );
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-11', '01-14', '01-18']);
  });

  it('9b: past its new end the waiting one is canceled', async () => {
    const w = await change({ ...daily, at: '07:00' }, '01-08 12:00', {
      ...{ ...daily, at: '07:00', ends: { times: 4 } },
    });
    expect([w.chat.length, last(w.state('piece-1'))]).toEqual([4, 'canceled']);
  });

  it('9b: an end by mistake, taken back two minutes later: nobody loses a text', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    await w.change('piece-1', { ...daily, at: '07:00', ends: { times: 1 } }, on(NY, '01-06 12:00'));
    await w.tick(on(NY, '01-06 12:01'));
    expect([w.due('piece-1').pop(), waiting(w)]).toEqual(['01-07 07:00', 1]);
    await w.change('piece-1', { ...daily, at: '07:00' }, on(NY, '01-06 12:02'));
    await w.until(on(NY, '01-08 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-05', '01-06', '01-07', '01-08']);
  });

  it('9c, check 4: to once: Maya, who has had it, gets no more; Ana, who has not, gets it once', async () => {
    const w = world();
    w.piece({ offset_days: 2, at: '07:00', repeat: { every_days: 1 } });
    await w.buy('maya', on(NY, '01-01 12:00'));
    await w.until(on(NY, '01-04 12:00'));
    await w.buy('ana', on(NY, '01-04 12:00'));
    await w.until(on(NY, '01-05 12:00'));
    await w.change('piece-1', { offset_days: 2, at: '07:00' }, on(NY, '01-05 12:00'));
    await w.until(on(NY, '03-01 00:00'));
    expect([w.read('maya'), w.read('ana')].map((all) => all.map((m) => m.slice(0, 5)))).toEqual([
      ['01-03', '01-04', '01-05'],
      ['01-06'],
    ]);
    expect(w.waiting('piece-1')).toEqual([]);
  });

  it('9d: from once to a repeat: who still waits gets the repeat; who has had it gets nothing', async () => {
    const w = world();
    w.piece({ offset_days: 2, at: '07:00' });
    await w.buy('maya', on(NY, '01-01 12:00'));
    await w.until(on(NY, '01-04 12:00'));
    await w.buy('ana', on(NY, '01-04 12:00'));
    await w.until(on(NY, '01-05 12:00'));
    const to = { offset_days: 2, at: '07:00', repeat: { every_days: 2 } };
    await w.change('piece-1', to, on(NY, '01-05 12:00'));
    await w.until(on(NY, '01-10 12:00'));
    expect([w.read('maya'), w.read('ana')].map((all) => all.map((m) => m.slice(0, 5)))).toEqual([
      ['01-03'],
      ['01-06', '01-08', '01-10'],
    ]);
  });

  it.each([
    // From Day 11 at 9:00 (01-14), changed at 12:00 on that day or some days before it.
    ['the new day and hour are ahead', { offset_days: 20 }, '01-12 12:00', '01-24 09:00'],
    ['another hour, still ahead', { offset_days: 10, at: '18:30' }, '01-12 12:00', '01-14 18:30'],
    [
      'the new day is past: the old day at the new hour',
      { offset_days: 2, at: '18:30' },
      '01-12 12:00',
      '01-14 18:30',
    ],
    [
      'that is past too, by an hour: now',
      { offset_days: 10, at: '07:00' },
      '01-14 08:00',
      '01-14 08:00',
    ],
  ])('9a: once: %s', async (_name, to, at, comes) => {
    const w = await change({ offset_days: 10 }, at, to, '03-01 00:00');
    expect(w.read('maya')).toEqual([`${comes} piece-1`]);
  });

  it('9a: once, and both are past by more than 12 hours: left out', async () => {
    const w = await change({ offset_days: 10, at: '23:00' }, '01-14 20:00', {
      offset_days: 10,
      at: '05:00',
    });
    expect([w.chat, w.state('piece-1')]).toEqual([[], ['skipped']]);
  });

  it.each([
    ['once (pin)', { offset_days: 5, at: '07:00' }, { offset_days: 5, at: '08:00' }, []],
    ['a repeat', { ...daily, at: '07:00' }, { ...daily, at: '08:00' }, ['02-01 08:00 piece-1']],
  ])(
    '9, attack g: %s, the hour changed while the plan is locked and paid three weeks later: no old text',
    async (_name, from, to, comes) => {
      const w = await joined(from);
      w.purchases[0].entitlement_active = false;
      await w.change('piece-1', to, on(NY, '01-10 12:00'));
      await w.until(on(NY, '01-31 12:00'));
      jest.setSystemTime(on(NY, '01-31 12:00'));
      w.purchases[0].entitlement_active = true;
      await w.entitled('buy-1');
      await w.until(on(NY, '02-01 12:00'));
      expect(w.read('maya')).toEqual(comes);
    },
  );

  it('9, attack g, pin: changed and changed back while the plan is locked: no old text either', async () => {
    const w = await joined({ offset_days: 5, at: '07:00' });
    w.purchases[0].entitlement_active = false;
    await w.change('piece-1', { offset_days: 5, at: '08:00' }, on(NY, '01-31 08:00'));
    await w.change('piece-1', { offset_days: 5, at: '07:00' }, on(NY, '01-31 08:01'));
    w.purchases[0].entitlement_active = true;
    await w.until(on(NY, '02-28 12:00'));
    expect([w.chat, w.state('piece-1')]).toEqual([[], ['skipped']]);
  });

  it.each([
    ['another hour', { offset_days: 29, at: '18:30' }, '01-08 18:30'],
    ['another day (pin)', { offset_days: 40 }, '01-08 09:00'],
    ['a repeat', { ...daily, at: '18:30' }, '01-08 18:30'],
  ])(
    '9e, attack g, check 7: a Day 30 text sent by hand for Friday, changed on Wednesday to %s: on Friday, once',
    async (_name, to, comes) => {
      const w = world();
      await w.buy('maya', on(NY, '01-04 12:00'));
      const piece = w.piece({ offset_days: 29 });
      jest.setSystemTime(on(NY, '01-05 12:00'));
      await w.push(piece, on(NY, '01-08 09:00'));
      await w.change(piece, to, on(NY, '01-06 12:00'));
      await w.until(on(NY, '03-01 00:00'));
      expect([w.read('maya'), w.waiting(piece)]).toEqual([[`${comes} piece-1`], []]);
    },
  );

  it('9: a text changed to another day is not sent at once, and is not taken when it is planned again', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.change('piece-1', { ...daily, at: '06:30' }, on(NY, '01-05 03:00'));
    w.writes.length = 0;
    await w.tick(on(NY, '01-05 03:01'));
    expect([w.writes, w.due('piece-1'), w.chat]).toEqual([['moved row-1'], ['01-05 06:30'], []]);
  });

  it('9: the rows wake in the transaction of the change', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.events.length = w.writes.length = 0;
    await w.change('piece-1', { ...daily, at: '06:30' }, on(NY, '01-05 03:00'));
    expect([w.events, w.writes, w.due('piece-1')]).toEqual([
      ['begin', 'commit'],
      ['moved row-1'],
      ['01-05 03:00'],
    ]);
  });

  it.each<[string, Row]>([
    ['the same settings', { ...daily, at: '09:00' }],
    ['a pause', { ...daily, paused: true }],
    ['the questions', { ...daily, check_in: { ask: ['mood'], own: [] } }],
  ])('9: %s wakes nobody', async (_name, to) => {
    const w = await joined(daily, { asset_id: 'check_in' });
    w.writes.length = 0;
    await w.change('piece-1', to, on(NY, '01-05 03:00'));
    expect([w.writes, w.due('piece-1')]).toEqual([[], ['01-05 09:00']]);
  });

  it('9 pin: new words wake nobody and open no transaction', async () => {
    const w = await joined({ offset_days: 3 });
    w.writes.length = w.events.length = 0;
    await w.contents.patch('kim', 'pkg', 'piece-1', { display_caption: 'new words' });
    expect([w.writes, w.events]).toEqual([[], []]);
  });

  it('4, 9 pin: a row written before both changes, without a plan, is neither woken nor planned again', async () => {
    const w = await joined({ offset_days: 3 });
    w.rows[0].cadence_payload = { offset_days: 3 };
    await w.change('piece-1', { offset_days: 5 }, on(NY, '01-05 03:00'));
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya')).toEqual(['01-07 09:00 piece-1']);
  });

  it('4: a row written by PACKAGE-DAYS-BE under older settings is planned by the ones of now when it is due', async () => {
    const w = await joined({ offset_days: 3 });
    w.pieces[0].cadence_payload = { offset_days: 5, at: '18:30' };
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya')).toEqual(['01-09 18:30 piece-1']);
  });

  it.each<[string, Row, Row, string | undefined, string[]]>([
    ['from right away to a day', {}, { offset_days: 5 }, undefined, ['01-04 23:00']],
    ['from a day to right away', { offset_days: 5 }, {}, 'immediate', ['01-09 09:00']],
  ])('10 pin: %s: for new clients only', async (_name, from, to, kind, comes) => {
    const w = await joined(from);
    w.writes.length = 0;
    await w.change('piece-1', to, on(NY, '01-05 12:00'), kind);
    expect(w.writes).toEqual([]);
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya').map((m) => m.slice(0, 11))).toEqual(comes);
  });

  it('10 pin: to another day and a minute later to right away: the one that waits keeps the day it had', async () => {
    const w = await joined({ offset_days: 5 });
    await w.change('piece-1', { offset_days: 6 }, on(NY, '01-05 12:00'));
    await w.change('piece-1', {}, on(NY, '01-05 12:00'), 'immediate');
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya').map((m) => m.slice(0, 11))).toEqual(['01-09 09:00']);
  });

  it('9, attack d: changed in the second the dispatcher holds it: it goes as it was, the next one by the new settings', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.hooks.locked = () => {
      w.pieces[0].cadence_payload = { ...daily, at: '06:30' };
    };
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.read('maya'), w.due('piece-1')]).toEqual([
      ['01-05 07:00 piece-1'],
      ['01-05 07:00', '01-06 06:30'],
    ]);
  });

  it('9, attack d: changed after the take and before the second try: the one that made its next row is not planned again', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.hooks.send = () => {
      w.hooks.send = () => undefined;
      throw new Error('the chat is down');
    };
    await w.tick(on(NY, '01-05 07:00'));
    await w.change('piece-1', { ...daily, at: '06:30' }, on(NY, '01-05 07:01'));
    await w.until(on(NY, '01-07 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 11))).toEqual([
      '01-05 07:01',
      '01-06 06:30',
      '01-07 06:30',
    ]);
    expect(waiting(w)).toBe(1);
  });

  it('attack c: five changes in one minute, to once and back, 60 clients under way, the dispatcher running', async () => {
    const w = world();
    w.piece({ ...daily, at: '07:00' });
    const all = Array.from({ length: 60 }, (_, i) => `client-${i}`);
    all.forEach((who, i) => (w.zones[who] = i % 2 ? NY : LA));
    for (let day = 1; day <= 4; day += 1) {
      const noon = on(NY, `01-0${day} 12:00`);
      await w.until(noon);
      for (const who of all.filter((_, i) => i % 4 === day - 1)) await w.buy(who, noon);
    }
    await w.until(on(NY, '01-06 12:00'));
    const changes: Row[] = [
      { ...daily, at: '06:30' },
      { offset_days: 0, at: '06:30' },
      { offset_days: 0, at: '06:30', repeat: weekly(1, 1, 4) },
      { offset_days: 0, at: '07:00' },
      { ...daily, at: '07:00' },
    ];
    for (const [i, to] of changes.entries()) {
      const at = new Date(on(NY, '01-06 12:00').getTime() + i * 10_000);
      await w.change('piece-1', to, at);
      await w.tick(new Date(at.getTime() + 5_000));
    }
    await w.until(on(LA, '01-08 12:00'));
    for (const who of all) {
      const days = w.read(who).map((m) => m.slice(0, 11));
      const first = days[0].slice(0, 5);
      const expected = ['01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08'];
      expect(days).toEqual(expected.filter((d) => d >= first).map((d) => `${d} 07:00`));
    }
    expect(w.waiting('piece-1')).toHaveLength(60);
  });
});

describe('pause', () => {
  it('11, check 5: paused for two weeks: nothing comes, nothing is made up, and it goes on by itself', async () => {
    const payload = { offset_days: 0, at: '07:00', repeat: weekly(1, 1, 4) };
    const w = await joined(payload);
    await w.until(on(NY, '01-08 12:00'));
    await w.change('piece-1', { ...payload, paused: true }, on(NY, '01-08 12:00'));
    await w.until(on(NY, '01-22 12:00'));
    expect([w.chat.length, waiting(w)]).toEqual([1, 1]);
    await w.change('piece-1', payload, on(NY, '01-22 12:00'));
    await w.until(on(NY, '01-29 00:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-07', '01-25', '01-28']);
    expect(w.rows.filter((r) => r.status === 'skipped')).toHaveLength(4);
  });

  it('11: a text that goes once and falls into the pause is left out', async () => {
    const w = await joined({ offset_days: 2 });
    await w.change('piece-1', { offset_days: 2, paused: true }, on(NY, '01-05 12:00'));
    await w.until(on(NY, '01-10 12:00'));
    await w.change('piece-1', { offset_days: 2 }, on(NY, '01-10 12:00'));
    await w.until(on(NY, '02-01 00:00'));
    expect([w.chat, w.state('piece-1')]).toEqual([[], ['skipped']]);
  });

  it('11: a "Right away" text that is paused is not planned at a purchase; the others are', async () => {
    const w = world();
    const paused = w.piece({ paused: true });
    const other = w.piece();
    await w.buy('maya', JOIN);
    expect([w.state(paused), w.state(other)]).toEqual([[], ['fired']]);
  });

  it('11: a "Right away" row that waits when the purchase is told again is left to the dispatcher, which leaves it out', async () => {
    const w = await joined({}, { asset_id: 'message' });
    Object.assign(w.rows[0], { status: 'pending', materialised_ref: null });
    w.chat.length = 0;
    w.pieces[0].cadence_payload = { paused: true };
    await w.entitled('buy-1');
    await w.tick(new Date(JOIN.getTime() + 60_000));
    expect([w.chat, w.state('piece-1')]).toEqual([[], ['skipped']]);
  });

  it('11: on completion too: the one that falls due in the pause is left out', async () => {
    const w = await joined({ paused: true }, { cadence_kind: 'on_completion' });
    w.rows[0].fire_at = on(NY, '01-06 12:00');
    await w.tick(on(NY, '01-06 12:00'));
    expect([w.chat, w.state('piece-1')]).toEqual([[], ['skipped']]);
  });

  it('11, attack f: the paper plane on a paused text answers 409, before the press and at it', async () => {
    const w = await joined({ offset_days: 2, paused: true });
    const refused = {
      status: 409,
      response: {
        error: 'MESSAGE_PAUSED',
        message: 'This one is paused. Turn it on first, then send it.',
      },
    };
    await expect(w.push('piece-1', on(NY, '01-08 09:00'))).rejects.toMatchObject(refused);
    await expect(w.preview('piece-1')).rejects.toMatchObject(refused);
    expect(w.rows).toHaveLength(1);
  });
});

describe('a client the coach has archived', () => {
  it('for ten days, then back: the repeat stops and goes on with its next date, what goes once still comes', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.piece({ offset_days: 6, at: '12:00' });
    await w.buy('ben', JOIN);
    await w.until(on(NY, '01-05 12:00'));
    w.archived.ben = on(NY, '01-05 12:00');
    await w.until(on(NY, '01-15 12:00'));
    expect(w.read('ben', NY)).toEqual(['01-05 10:00 piece-1', '01-10 15:00 piece-2']);
    expect(waiting(w, 'buy-2')).toBe(1);
    w.archived.ben = null;
    await w.until(on(NY, '01-17 12:00'));
    expect(w.read('ben', NY).slice(2)).toEqual(['01-16 10:00 piece-1', '01-17 10:00 piece-1']);
    const his = w.rows.filter((r) => r.client_purchase_id === 'buy-2' && r.status === 'skipped');
    expect(his.map((r) => r.failure_reason)).toEqual(Array(10).fill('the client is archived'));
    // Nobody else is touched.
    expect(w.read('maya')).toHaveLength(13);
  });

  it('the days they are away count: after 5 times it is over', async () => {
    const w = await joined({ ...daily, at: '07:00', ends: { times: 5 } });
    await w.until(on(NY, '01-06 12:00'));
    w.archived.maya = on(NY, '01-06 12:00');
    await w.until(on(NY, '01-08 12:00'));
    w.archived.maya = null;
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-05', '01-06', '01-09']);
  });

  it('changed to once while they are away: it is a piece that comes once, and is delivered', async () => {
    const w = await joined({ offset_days: 3, at: '07:00', repeat: { every_days: 1 } });
    w.archived.maya = on(NY, '01-05 12:00');
    await w.change('piece-1', { offset_days: 3, at: '07:00' }, on(NY, '01-05 13:00'));
    await w.until(on(NY, '02-01 00:00'));
    expect(w.read('maya')).toEqual(['01-07 07:00 piece-1']);
  });
});

describe('one row that fails does not stop the others of that minute', () => {
  const two = async () => {
    const w = await joined({ ...daily, at: '07:00' });
    w.zones.ben = NY;
    await w.buy('ben', JOIN);
    return w;
  };

  it('before it is taken: the others go out, and it goes out a minute later', async () => {
    const w = await two();
    const read = w.db.clientPurchase.findUnique;
    w.db.clientPurchase.findUnique = async (args: Row) => {
      if (args.where.id === 'buy-1') throw new RangeError('it can not be read');
      return read(args);
    };
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.read('maya'), w.read('ben')]).toEqual([[], ['01-05 07:00 piece-1']]);
    w.db.clientPurchase.findUnique = read;
    await w.tick(on(NY, '01-05 07:01'));
    expect(w.read('maya')).toEqual(['01-05 07:01 piece-1']);
    expect([waiting(w, 'buy-1'), waiting(w, 'buy-2')]).toEqual([1, 1]);
  });

  it('after it is taken: the others go out, and it goes out when its take has run out', async () => {
    const w = await two();
    const read = w.db.clientPurchase.findUnique;
    let reads = 0;
    w.db.clientPurchase.findUnique = async (args: Row) => {
      // The first read is the look before the take, the second one the step after it.
      if (args.where.id === 'buy-1' && (reads += 1) === 2) throw new Error('it can not be read');
      return read(args);
    };
    await w.tick(on(NY, '01-05 07:00'));
    expect([w.read('maya'), w.read('ben')]).toEqual([[], ['01-05 07:00 piece-1']]);
    await w.tick(on(NY, '01-05 07:06'));
    expect(w.read('maya')).toEqual(['01-05 07:06 piece-1']);
    expect([waiting(w, 'buy-1'), waiting(w, 'buy-2')]).toEqual([1, 1]);
  });
});

describe('the paper plane on a text that repeats', () => {
  const mornings = { offset_days: 0, at: '07:00', repeat: weekly(1, 1, 4) };
  /** Maya and Ben bought before the coach made this text. */
  const sold = async (payload: Row) => {
    const w = world();
    await w.buy('maya', on(NY, '01-04 12:00'));
    await w.buy('ben', on(NY, '01-05 12:00'));
    const piece = w.piece(payload);
    jest.setSystemTime(on(NY, '01-08 12:00'));
    return { w, piece };
  };

  it.each(['push_existing', 'resend'] as const)(
    '13, check 6: %s gives each client the next date, whatever day was picked; twice adds nothing',
    async (mode) => {
      const { w, piece } = await sold(mornings);
      const send = () => w.push(piece, on(NY, '01-20 09:00'), 'kim', mode);
      expect(await w.preview(piece, mode)).toMatchObject({ count: 2 });
      expect(await send()).toMatchObject({ scheduled: 2, skipped: 0 });
      expect(w.rows.map((r) => r.cadence_payload.plan)).toEqual([
        { day1: '2027-01-04', on: '2027-01-11', n: 1 },
        { day1: '2027-01-05', on: '2027-01-11', n: 1 },
      ]);
      expect(await w.preview(piece, mode)).toMatchObject({ count: 0 });
      expect(await send()).toMatchObject({ scheduled: 0, skipped: 2 });
      await w.until(on(LA, '01-15 00:00'));
      const comes = ['01-11 07:00 piece-1', '01-14 07:00 piece-1'];
      expect([w.read('maya'), w.read('ben')]).toEqual([comes, comes]);
    },
  );

  it('13, attack f: changed from once after clients had it: the paper plane gives them the repeat', async () => {
    const w = await joined({ offset_days: 1, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    await w.change('piece-1', { ...daily, at: '07:00' }, on(NY, '01-06 12:00'));
    expect(await w.preview('piece-1')).toMatchObject({ count: 1, already_delivered: 1 });
    expect(await w.push('piece-1', on(NY, '01-06 09:00'))).toMatchObject({ scheduled: 1 });
    expect(w.rows[1]).toMatchObject({ push_seq: 1, fire_at: on(NY, '01-07 07:00') });
    await w.until(on(NY, '01-09 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual(['01-05', '01-07', '01-08', '01-09']);
  });

  it('13: a client past the end of the repeat is left out of the count and of the send', async () => {
    const { w, piece } = await sold({ ...daily, at: '07:00', ends: { offset_days: 4 } });
    // The last day is 01-08 for Maya, its hour is gone; for Ben it is 01-09.
    expect(await w.preview(piece)).toMatchObject({ count: 1 });
    expect(await w.push(piece, on(NY, '01-08 09:00'))).toMatchObject({ scheduled: 1, skipped: 1 });
    expect(w.rows.map((r) => r.client_purchase_id)).toEqual(['buy-2']);
  });

  it('13: a day of long ago in the request is no reason to refuse: it is not used', async () => {
    const { w, piece } = await sold(mornings);
    expect(await w.push(piece, on(NY, '01-01 09:00'))).toMatchObject({ scheduled: 2 });
  });

  it('13: a client with two purchases gets it once, on the plan that is live', async () => {
    const { w, piece } = await sold(mornings);
    w.purchases[0].entitlement_active = false;
    await w.buy('maya', on(NY, '01-08 12:00'));
    w.rows.length = 0;
    expect(await w.push(piece, on(NY, '01-08 09:00'))).toMatchObject({ scheduled: 2 });
    expect(w.rows.map((r) => r.client_purchase_id).sort()).toEqual(['buy-2', 'buy-3']);
  });

  it('13: a plan that is over gets none, and a row that waits there holds no other plan back', async () => {
    const { w, piece } = await sold(mornings);
    await w.push(piece, on(NY, '01-08 09:00'));
    // The first plan of each has ended with its row still waiting; Maya has bought again.
    for (const sale of w.purchases) sale.access_expires_at = on(NY, '01-09 12:00');
    const again = await w.buy('maya', on(NY, '01-10 12:00'));
    w.rows.splice(2);
    expect(await w.preview(piece)).toMatchObject({ count: 1 });
    expect(await w.push(piece, on(NY, '01-10 09:00'))).toMatchObject({ scheduled: 1, skipped: 2 });
    expect(w.rows[2].client_purchase_id).toBe(again);
  });

  it('13 pin: a text that goes once and was sent by hand has no number and makes no next row', async () => {
    const { w, piece } = await sold({ offset_days: 3 });
    await w.push(piece, on(NY, '01-11 09:00'));
    expect(w.rows[0].cadence_payload.plan).toEqual({
      day1: '2027-01-04',
      on: '2027-01-11',
      hand: true,
    });
    await w.until(on(NY, '02-01 00:00'));
    expect(w.rows).toHaveLength(2);
  });

  it('14: push to existing leaves the waiting rows of a text that repeats alone', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    const before = w.rows.map((r) => ({ ...r }));
    const answer = await w.contents.pushToExisting('kim', 'pkg', 'piece-1', { push: true });
    expect([answer.drops_updated, w.rows]).toEqual([0, before]);
  });
});

describe('a second purchase', () => {
  it('15, attack h: a text that repeats is planned again; the welcome that goes once is not', async () => {
    const w = world();
    const welcome = w.piece({ offset_days: 1 });
    const repeat = w.piece({ ...daily, at: '07:00' });
    await w.buy('maya', JOIN);
    await w.until(on(NY, '01-06 12:00'));
    w.purchases[0].entitlement_active = false;
    await w.buy('maya', on(NY, '01-20 12:00'));
    await w.until(on(NY, '01-22 12:00'));
    expect(w.state(welcome)).toEqual(['delivered']);
    expect(
      w
        .read('maya')
        .filter((m) => m.endsWith(repeat))
        .map((m) => m.slice(0, 5)),
    ).toEqual(['01-05', '01-06', '01-21', '01-22']);
  });

  it('15, attack h: two purchases that are live at once: one chain, by the newer one', async () => {
    const w = await joined({ ...daily, at: '07:00' });
    await w.until(on(NY, '01-06 12:00'));
    await w.buy('maya', on(NY, '01-06 12:00'));
    await w.until(on(NY, '01-09 12:00'));
    expect(w.read('maya').map((m) => m.slice(0, 5))).toEqual([
      ...['01-05', '01-06', '01-07', '01-08', '01-09'],
    ]);
    expect([waiting(w, 'buy-1'), waiting(w, 'buy-2')]).toEqual([0, 1]);
  });

  it('15 pin: the same purchase told again plans nothing twice', async () => {
    const w = await joined({ ...daily, offset_days: 3 });
    await w.entitled('buy-1');
    expect(w.rows).toHaveLength(1);
  });
});

describe('20: settings of a wrong form', () => {
  const both = async (payload: Row, asset_type = 'auto_message', kind?: string) => {
    const w = world();
    const asset_id = asset_type === 'auto_message' ? 'message' : 'asset-1';
    Object.assign(w.contents, { assertAssetOwnedByCoach: async () => undefined });
    const piece = w.piece({ offset_days: 2 }, { asset_type, asset_id });
    const day = payload.release_at ? 'fixed_calendar' : 'relative_to_purchase';
    const cadence = { cadence_kind: kind ?? day, cadence_payload: payload };
    const words = { asset_type, asset_id, display_caption: 'words', ...cadence };
    const answer = (run: Promise<Row>) =>
      run.then(
        () => 'saved',
        (e) => [e.status, e.response.error, e.response.message],
      );
    return [
      await answer(w.contents.attach('kim', 'kim', 'pkg', words)),
      await answer(w.contents.patch('kim', 'pkg', piece, cadence)),
    ];
  };
  const day = (more: Row) => ({ offset_days: 2, ...more });
  const date = (more: Row) => ({ release_at: '2027-02-01T14:00:00.000Z', ...more });
  const repeat = { every_days: 7 };

  it.each<[string, Row]>([
    ['every day', day({ repeat: { every_days: 1 } })],
    ['every 90 days, 200 times', day({ repeat: { every_days: 90 }, ends: { times: 200 } })],
    ['all weekdays, every 4 weeks', day({ repeat: weekly(4, 1, 2, 3, 4, 5, 6, 7) })],
    ['until its own first day', day({ repeat, ends: { offset_days: 2 } })],
    ['until Day 731', day({ repeat, ends: { offset_days: 730 } })],
    ['Day 366', { offset_days: 365 }],
    ['the last day of 2100', { release_at: '2100-12-31T12:00:00.000Z' }],
    ['on a date until that date', date({ repeat, ends: { date: '2027-02-01' } })],
    ['paused', day({ repeat, paused: true })],
    ['once and paused', day({ paused: true })],
  ])('20: saved: %s', async (_name, payload) => {
    expect(await both(payload)).toEqual(['saved', 'saved']);
  });

  it('12: a pause is for a text at any time', async () => {
    for (const kind of ['immediate', 'on_completion'])
      expect(await both({ paused: true }, 'auto_message', kind)).toEqual(['saved', 'saved']);
  });

  it.each<[string, Row]>([
    ['no weekday', day({ repeat: weekly(1) })],
    ['twice the same weekday', day({ repeat: weekly(1, 1, 1) })],
    ['weekday 0', day({ repeat: weekly(1, 0) })],
    ['weekday 8', day({ repeat: weekly(1, 8) })],
    ['every 0 weeks', day({ repeat: weekly(0, 1) })],
    ['every 5 weeks', day({ repeat: weekly(5, 1) })],
    ['weekdays without a number of weeks', day({ repeat: { weekdays: [1] } })],
    ['every 0 days', day({ repeat: { every_days: 0 } })],
    ['every 91 days', day({ repeat: { every_days: 91 } })],
    ['every one and a half days', day({ repeat: { every_days: 1.5 } })],
    ['days and weekdays at once', day({ repeat: { every_days: 1, ...weekly(1, 1) } })],
    ['an end without a repeat', day({ ends: { times: 5 } })],
    ['0 times', day({ repeat, ends: { times: 0 } })],
    ['201 times', day({ repeat, ends: { times: 201 } })],
    ['Day 732', day({ repeat, ends: { offset_days: 731 } })],
    ['3: an end before its first day', day({ repeat, ends: { offset_days: 1 } })],
    ['3: a date before its first day', date({ repeat, ends: { date: '2027-01-31' } })],
    ['a date on a day', day({ repeat, ends: { date: '2027-03-01' } })],
    ['a day on a date', date({ repeat, ends: { offset_days: 60 } })],
    ['a date that does not exist', date({ repeat, ends: { date: '2027-02-30' } })],
    ['two ends', day({ repeat, ends: { times: 5, offset_days: 9 } })],
    ['paused: false', day({ paused: false })],
    ['until a date after 2100', date({ repeat, ends: { date: '2101-01-01' } })],
  ])('20: refused on attach and on patch: %s', async (_name, payload) => {
    for (const answer of await both(payload))
      expect(answer).toEqual([400, 'CADENCE_INVALID', expect.any(String)]);
  });

  it.each<[string, Row, string]>([
    ['Day 367', { offset_days: 366 }, 'Pick a day from 1 to 366.'],
    ['a date after 2100', { release_at: '2101-01-02T12:00Z' }, 'Pick a date from 2000 to 2100.'],
    ['a date before 2000', { release_at: '1999-12-30T12:00Z' }, 'Pick a date from 2000 to 2100.'],
  ])('20: refused in words, for every piece: %s', async (_name, payload, sentence) => {
    const refused = [
      [400, 'CONTENT_INVALID', sentence],
      [400, 'CADENCE_INVALID', sentence],
    ];
    expect(await both(payload)).toEqual(refused);
    expect(await both(payload, 'workout_plan')).toEqual(refused);
  });

  it.each<[string, Row]>([
    ['day', day({ repeat, ends: { offset_days: 1 } })],
    ['date', date({ repeat, ends: { date: '2027-01-31' } })],
  ])('20: an end before the first %s is refused in words', async (_name, payload) => {
    const sentence = 'The last day must not be before the first one.';
    const refused = [400, 'CADENCE_INVALID', sentence];
    expect(await both(payload)).toEqual([refused, refused]);
  });

  it('20: the day picked for the paper plane has the bounds of a date', () => {
    const answer = (fire_at: string) => {
      const press = { audience: 'all', mode: 'push_existing', fire_at };
      const { success, error } = PushRequestSchema.safeParse(press);
      return success ? 'taken' : error.issues[0].message;
    };
    expect(['2027-02-01T05:00:00.000Z', '2101-01-02T05:00:00.000Z'].map(answer)).toEqual([
      'taken',
      'Pick a date from 2000 to 2100.',
    ]);
  });

  it('20: weekdays are kept in their order', async () => {
    const w = world();
    const piece = w.piece({ offset_days: 2 });
    const cadence_payload = day({ repeat: weekly(1, 4, 1) });
    await w.contents.patch('kim', 'pkg', piece, {
      ...{ cadence_kind: 'relative_to_purchase', cadence_payload },
    });
    expect(w.pieces[0].cadence_payload.repeat.weekdays).toEqual([1, 4]);
  });

  it.each([
    [day({ repeat }), 'Only messages and check-ins can repeat.'],
    [day({ paused: true }), 'Only messages and check-ins can be paused.'],
  ])('12, 20: on a piece that is not a text it is refused in words', async (payload, sentence) => {
    const refused = [400, 'CADENCE_INVALID', sentence];
    expect(await both(payload, 'workout_plan')).toEqual([refused, refused]);
  });
});

it('5: a client in a block: that one is left out, the next one is still written', async () => {
  const w = await joined({ ...daily, at: '07:00' });
  w.hooks.send = () => {
    throw new ForbiddenException({ error: 'BLOCKED' });
  };
  await w.tick(on(NY, '01-05 07:00'));
  expect(w.state('piece-1')).toEqual(['skipped', 'pending']);
});
