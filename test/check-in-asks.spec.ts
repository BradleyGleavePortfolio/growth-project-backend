/**
 * CHECKIN-ASKS-BE: the coach decides what a check-in of a package asks. Saving goes through the real
 * PackageContentsService, sending through the real dispatcher, gate and message resolver, on a small stand-in for the
 * database; the chat keeps the card it is given. What the client's phone asks is read back with the reader of
 * CHECKIN-KEPT-BE. Coach Kim, clients Maya and Ben: made up. The number in a name is the point of the job it holds.
 * "pin:" cases are green before the change and must stay green; the others are red there.
 */
import { zonedWallTimeToUtc } from '../src/broadcasts/tz';
import { readCard } from '../src/check-ins/check-in-questions';
import { AssignableAssetResolverRegistry } from '../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../src/packages/asset-resolvers/auto-message.resolver';
import { DripDispatcherCron } from '../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../src/packages/package-contents.service';
import { stub } from './utils/trial-fakes';

type Row = Record<string, any>;
const NY = 'America/New_York';
const FRIDAY = zonedWallTimeToUtc(2027, 1, 8, 9, 0, NY);
const HARDEST = 'What was the hardest part of this week?';
const ID = /^[A-Za-z0-9]{8}$/;

const q = (text: string, id?: string, kind = 'words') => ({ ...(id && { id }), kind, text });
/** Kim's Friday check-in: energy and her own question. */
const asks = (over: Row = {}): Row => ({ ask: ['energy'], own: [q(HARDEST)], ...over });

function world() {
  const pieces: Row[] = [];
  const checkedIn = new Set<string>();
  const chat: Array<{ to: string; body: string; card?: any }> = [];
  const sale = { status: 'paid' };
  const find = async ({ where }: Row) => {
    const hit = where.id ? pieces.find((p) => p.id === where.id) : pieces[pieces.length - 1];
    return hit ? structuredClone(hit) : null;
  };
  /** What the column keeps: JSON, no reference to what was sent. */
  const kept = (data: Row) => JSON.parse(JSON.stringify(data));
  const db: Row = {
    coachPackageContent: {
      ...{ findFirst: find, findUnique: find },
      create: async ({ data }: Row) => {
        pieces.push({ id: `piece-${pieces.length + 1}`, removed_at: null, ...kept(data) });
        return pieces[pieces.length - 1];
      },
      update: async ({ where, data }: Row) =>
        Object.assign(pieces.find((p) => p.id === where.id)!, kept(data)),
    },
    workoutPlan: { findFirst: async () => ({ id: 'plan' }) },
    scheduledDrop: { update: async () => ({}), updateMany: async () => ({ count: 1 }) },
    clientPurchase: {
      findUnique: async ({ where }: Row) => ({
        ...{ id: where.id, client_user_id: where.id.replace('buy-', ''), coach_user_id: 'kim' },
        ...{ package_id: 'pkg', status: sale.status, entitlement_active: true },
      }),
    },
    user: { findUnique: async () => ({ name: 'Maya Lopez', email: '', coach_id: 'kim' }) },
    checkIn: {
      findUnique: async ({ where }: Row) => {
        const { user_id, date } = where.CheckIn_user_id_date_key;
        return checkedIn.has(`${user_id} ${date.toISOString().slice(0, 10)}`) ? { id: 'c' } : null;
      },
    },
    notificationPreferences: {
      findUnique: async () => ({ timezone: NY, timezone_updated_at: new Date() }),
    },
    dripResolverMarker: { create: async () => ({}), update: async () => ({}) },
    $executeRaw: async () => 1,
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
  };
  const messaging = {
    sendAsCoach: async (_coach: string, to: string, { body }: Row, { card }: Row) => {
      chat.push(structuredClone({ to, body, card }));
      return { id: `m-${chat.length}` };
    },
  };
  const scope = { resolve: async () => ({ actingCoachId: 'kim' }), onlyInTx: async () => false };
  const quiet = { createNotification: async () => null, sendPush: async () => null };
  const contents = new PackageContentsService(
    stub(db),
    stub({ requireOwnedPackage: async () => ({}) }),
    stub({ getHeadCoachIdForSubCoach: async () => null }),
    stub({ write: async () => undefined }),
  );
  const resolver = new AutoMessageAssetResolver(stub(messaging), stub(scope), stub(db));
  const registry = new AssignableAssetResolverRegistry([resolver]);
  const cron = stub<{ dispatch(row: Row, now: Date): Promise<string> }>(
    new DripDispatcherCron(stub(db), registry, stub(quiet)),
  );
  const w = {
    ...{ pieces, checkedIn, chat, sale, contents },
    attach: (cadence_payload: Row, over: Row = {}) =>
      contents.attach('kim', 'kim', 'pkg', {
        ...{ asset_type: 'auto_message', asset_id: 'check_in', display_caption: 'How was week 1?' },
        cadence_kind: 'offset_days' in cadence_payload ? 'relative_to_purchase' : 'immediate',
        ...{ cadence_payload, ...over },
      }),
    /** The app sends the time and what stands beside it back together. */
    patch: (piece: string, cadence_payload: Row, cadence_kind = 'relative_to_purchase') =>
      contents.patch('kim', 'pkg', piece, { cadence_kind, cadence_payload }),
    /** What stands in the piece now. */
    now: (piece: string): Row => pieces.find((p) => p.id === piece)!.cadence_payload,
    /** The client's row, written when `who` bought: a copy of the piece as it was then. */
    row: (who: string, piece: string): Row => {
      const {
        id: _id,
        removed_at: _removed,
        ...own
      } = structuredClone(pieces.find((p) => p.id === piece)!);
      return {
        ...{ ...own, id: `row-${who}`, content_id: piece, client_purchase_id: `buy-${who}` },
        ...{ status: 'dispatching', attempt_count: 0, push_seq: 0, materialised_ref: null },
        ...{ fire_at: FRIDAY, created_at: new Date(FRIDAY.getTime() - 86_400_000) },
      };
    },
    /** The hour of that row has come. */
    send: (row: Row, at = FRIDAY) => cron.dispatch(row, at),
    cards: (who: string) => chat.filter((m) => m.to === who).map((m) => m.card),
  };
  return w;
}

const refused = (call: Promise<unknown>): Promise<Row> =>
  call.then(
    () => ({ status: 'saved' }),
    (e) => ({ status: e.getStatus(), ...e.getResponse() }),
  );

const DAY = { offset_days: 4, at: '09:00' };

describe('saving', () => {
  it.each<[string, string, Row]>([
    ['on a day', 'relative_to_purchase', DAY],
    ['on a date', 'fixed_calendar', { release_at: '2027-01-08T12:00:00.000Z', at: '18:30' }],
    ['right away', 'immediate', {}],
    ['on completion', 'on_completion', { depends_on_content_id: 'workout' }],
  ])(
    '1, 3: %s: what Kim picked is kept, on attach and on patch, and stays when saved unchanged',
    async (_when, cadence_kind, time) => {
      const w = world();
      const check_in = asks({ when_done: 'send' });
      await w.attach({ ...time, check_in }, { cadence_kind });
      const first = structuredClone(w.now('piece-1'));
      const own = [{ id: expect.stringMatching(ID), kind: 'words', text: HARDEST }];
      expect(first).toEqual({
        ...time,
        check_in: { ask: ['energy'], own, when_done: 'send' },
      });
      await w.patch('piece-1', first, cadence_kind);
      expect(JSON.stringify(w.now('piece-1'))).toBe(JSON.stringify(first));
      await w.patch('piece-1', time, cadence_kind);
      expect(w.now('piece-1')).toEqual(time);
      await w.patch('piece-1', { ...time, check_in: asks() }, cadence_kind);
      expect(w.now('piece-1')).toEqual({ ...time, check_in: { ask: ['energy'], own } });
    },
  );

  it.each<[string, Row]>([
    ['a message', { asset_id: 'message' }],
    ['a workout', { asset_type: 'workout_plan', asset_id: 'plan' }],
  ])('1: %s asks nothing: refused on attach and on patch', async (_what, over) => {
    const w = world();
    const attached = await refused(w.attach({ offset_days: 4, check_in: asks() }, over));
    w.pieces.push({ id: 'old', removed_at: null, asset_type: 'auto_message', ...over });
    w.pieces[0].display_caption = 'Hi';
    const patched = await refused(w.patch('old', { offset_days: 4, check_in: asks() }));
    const no = {
      status: 400,
      error: 'CADENCE_INVALID',
      message: 'Only a check-in asks questions.',
    };
    expect([attached, patched]).toEqual([no, no]);
    expect(w.pieces).toEqual([expect.not.objectContaining({ cadence_payload: expect.anything() })]);
  });

  const LONG = 'x'.repeat(201);
  it.each<[string, Row]>([
    ['2: a thing asked twice', asks({ ask: ['mood', 'mood'] })],
    ['2: the weight', asks({ ask: ['weight'] })],
    ['2: eleven questions', asks({ own: Array.from({ length: 11 }, (_, i) => q(`${i}?`)) })],
    ['2: a question of 201 letters', asks({ own: [q(LONG)] })],
    ['2: a question of two lines', asks({ own: [q('How was\nit?')] })],
    ['2: a question of two lines, the other way', asks({ own: [q('How was\u2028it?')] })],
    ['2: a question of spaces', asks({ own: [q('   ')] })],
    ['2: half of an emoji', asks({ own: [q('How \ud83d?')] })],
    ['3: a kind that is not there', asks({ own: [q('How was it?', undefined, 'photo')] })],
    ['3: two ids alike', asks({ own: [q('One?', 'aaaa1111'), q('Two?', 'aaaa1111')] })],
    ['3: an id of 100 letters', asks({ own: [q('One?', 'a'.repeat(100))] })],
    ['3: an id that names something else', asks({ own: [q('One?', '__proto__')] })],
    ['4: another choice for a day that is checked in', asks({ when_done: 'ask' })],
    ['2: no list of what is asked', { own: [q(HARDEST)] }],
    ['2: no list of own questions', { ask: ['energy'] }],
    ['1: a key nobody knows', asks({ repeat: 'weekly' })],
  ])('%s is refused, nothing is saved', async (_what, check_in) => {
    const w = world();
    await w.attach(DAY);
    const answers = [
      await refused(w.attach({ ...DAY, check_in })),
      await refused(w.patch('piece-1', { ...DAY, check_in })),
    ];
    const no = expect.objectContaining({ status: 400, error: 'CADENCE_INVALID' });
    expect(answers).toEqual([no, no]);
    expect(w.pieces.map((p) => p.cadence_payload)).toEqual([DAY]);
  });

  it('2: kept in one order; spaces go, an emoji, 200 letters and ten questions stay', async () => {
    const w = world();
    const texts = ['  How was it \u{1f60a}?  ', 'x'.repeat(200), ...'abcdefgh'];
    const own = texts.map((text) => q(text));
    await w.attach({ ...DAY, check_in: { ask: ['note', 'sleep', 'mood', 'energy'], own } });
    const { check_in } = w.now('piece-1');
    expect(check_in.ask).toEqual(['mood', 'energy', 'sleep', 'note']);
    expect(check_in.own.map((o: Row) => o.text)).toEqual(texts.map((text) => text.trim()));
    expect(new Set(check_in.own.map((o: Row) => o.id)).size).toBe(10);
  });

  it('2, ACCEPTANCE 5: Kim turns everything off: refused with one sentence', async () => {
    const w = world();
    await w.attach(DAY);
    const nothing = { ...DAY, check_in: { ask: [], own: [] } };
    const no = expect.objectContaining({
      ...{ status: 400, error: 'CHECK_IN_ASKS_NOTHING' },
      message: 'Pick at least one question, or write your own.',
    });
    expect([await refused(w.attach(nothing)), await refused(w.patch('piece-1', nothing))]).toEqual([
      no,
      no,
    ]);
    expect(w.pieces.map((p) => p.cadence_payload)).toEqual([DAY]);
  });

  it('3: a question keeps its id when its words change, and a new one beside it gets its own', async () => {
    const w = world();
    await w.attach({ ...DAY, check_in: asks() });
    const [{ id }] = w.now('piece-1').check_in.own;
    const own = [q('Rate your week', undefined, 'scale'), q('What went well?', id)];
    await w.patch('piece-1', { ...DAY, check_in: asks({ own }) });
    const now = w.now('piece-1').check_in.own;
    expect(now).toEqual([
      { id: expect.stringMatching(ID), kind: 'scale', text: 'Rate your week' },
      { id, kind: 'words', text: 'What went well?' },
    ]);
    expect(now[0].id).not.toBe(id);
  });

  it.each(['{first name}', '{name}', '[client name]', '{coach}'])(
    '5: %s in a question is a word nobody fills in: refused, nothing is saved',
    async (word) => {
      const w = world();
      const check_in = asks({ own: [q(HARDEST), q(`How was it, ${word}?`)] });
      const answer = await refused(w.attach({ ...DAY, check_in }));
      expect(answer).toMatchObject({ status: 400, error: 'MESSAGE_WORD_UNKNOWN', word });
      expect(answer.message).toBe(
        `${word} cannot be filled in. Write {first name} for the client's name, or take the brackets out.`,
      );
      expect(w.pieces).toEqual([]);
    },
  );

  it('5: other brackets in a question stay', async () => {
    const w = world();
    const texts = ['Rate it [1 to 5]', 'a { b', '{}'];
    await w.attach({ ...DAY, check_in: asks({ own: texts.map((text) => q(text)) }) });
    expect(w.now('piece-1').check_in.own.map((o: Row) => o.text)).toEqual(texts);
  });

  it('1 pin: a milestone has no questions, and a repeat or an end that is no setting stays refused', async () => {
    const w = world();
    const milestone = { milestone_key: 'k', check_in: asks() };
    const calls = [
      w.attach(milestone, { cadence_kind: 'on_milestone' }),
      ...['repeat', 'ends'].map((key) => w.attach({ ...DAY, [key]: true })),
    ];
    expect((await Promise.all(calls.map(refused))).map((r) => r.status)).toEqual(
      Array(3).fill(400),
    );
    expect(w.pieces).toEqual([]);
  });
});

describe('sending', () => {
  const card = (over: Row) => ({
    ...{ card_type: 'check_in', ref_id: 'piece-1' },
    snapshot: { title: 'Check-in', note: null, ...over },
  });

  it('5, ACCEPTANCE 1 and 2: Maya reads exactly the two on Friday, and still does when Kim changes them', async () => {
    const w = world();
    await w.attach({ ...DAY, check_in: asks() });
    const [{ id }] = w.now('piece-1').check_in.own;
    expect(await w.send(w.row('maya', 'piece-1'))).toBe('delivered');
    const friday = card({ ask: ['energy'], own: [{ id, kind: 'words', text: HARDEST }] });
    expect(w.cards('maya')).toEqual([friday]);
    expect(readCard(w.cards('maya')[0])).toEqual({
      ...{ piece: 'piece-1', ask: ['energy'] },
      own: [{ id, kind: 'words', text: HARDEST }],
    });
    await w.patch('piece-1', { ...DAY, check_in: asks({ ask: [], own: [q('Saturday?', id)] }) });
    expect(w.cards('maya')).toEqual([friday]);
  });

  it('5: what is asked is the piece as it is when it goes out, not as it was when Ben bought it', async () => {
    const w = world();
    await w.attach({ ...DAY, check_in: asks() });
    const waits = w.row('ben', 'piece-1');
    const own = [q('New?', 'aaaa1111', 'yes_no')];
    await w.patch('piece-1', { ...DAY, check_in: asks({ ask: ['note'], own }) });
    await w.send(waits);
    expect(w.cards('ben')).toEqual([card({ ask: ['note'], own })]);
  });

  it('5 pin, ACCEPTANCE 4: a check-in Kim never touched asks the four of today', async () => {
    const w = world();
    await w.attach(DAY);
    await w.send(w.row('maya', 'piece-1'));
    expect(w.cards('maya')).toEqual([card({})]);
    expect(readCard(w.cards('maya')[0])).toEqual({
      ...{ piece: 'piece-1', ask: ['mood', 'energy', 'sleep', 'note'], own: [] },
    });
  });

  it('5 pin: a message carries no card', async () => {
    const w = world();
    await w.attach(DAY, { asset_id: 'message' });
    await w.send(w.row('maya', 'piece-1'));
    expect(w.chat).toEqual([{ to: 'maya', body: 'How was week 1?', card: undefined }]);
  });

  it.each<[string, Row, number]>([
    ['Kim chose "send it anyway"', { check_in: asks({ when_done: 'send' }) }, 1],
    ['without that choice', { check_in: asks() }, 0],
    ['pin: a check-in Kim never touched', {}, 0],
  ])('4, ACCEPTANCE 3: Ben has checked in on Friday morning, %s', async (_what, picked, comes) => {
    const w = world();
    await w.attach({ ...DAY, ...picked });
    w.checkedIn.add('ben 2027-01-08');
    await w.send(w.row('ben', 'piece-1'));
    expect(w.chat).toHaveLength(comes);
  });

  it('4: the choice counts as it is when the hour comes, both ways', async () => {
    const w = world();
    await w.attach({ ...DAY, check_in: asks() });
    await w.attach({ ...DAY, check_in: asks({ when_done: 'send' }) });
    w.checkedIn.add('ben 2027-01-08');
    const [first, second] = [w.row('ben', 'piece-1'), w.row('ben', 'piece-2')];
    await w.patch('piece-1', { ...DAY, check_in: asks({ when_done: 'send' }) });
    await w.patch('piece-2', { ...DAY, check_in: asks() });
    await w.send(first);
    await w.send(second);
    expect(w.cards('ben').map((c) => c.ref_id)).toEqual(['piece-1']);
  });

  it.each<[string, (w: ReturnType<typeof world>) => unknown, number]>([
    ['Kim removed it', (w) => (w.pieces[0].removed_at = new Date()), 0],
    ['the payment is in dispute', (w) => (w.sale.status = 'disputed'), 0],
    ['it is 13 hours late', () => undefined, 13],
  ])('4 pin: "send it anyway" lifts no other step: %s', async (_what, happens, late) => {
    const w = world();
    await w.attach(DAY);
    w.pieces[0].cadence_payload = { ...DAY, check_in: asks({ when_done: 'send' }) };
    const row = w.row('ben', 'piece-1');
    happens(w);
    await w.send(row, new Date(FRIDAY.getTime() + late * 3_600_000));
    expect(w.chat).toEqual([]);
  });
});
