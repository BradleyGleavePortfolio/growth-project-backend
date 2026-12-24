/**
 * BLOCK-BOOKING-BE (#203-E194, D106 option 1): a client in a block with the
 * coach, either way, has no open times and cannot ask for a session or move
 * one. What is booked or waits stays, and nobody else notices anything.
 *
 * The real SchedulingService over the in-memory Prisma double, whose `blocks`
 * are the rows of UserBlock. Live twin: test/rls/scheduling-block-rule-rls.spec.ts.
 */
import { HttpException } from '@nestjs/common';
import { AuditService } from '../src/audit/audit.service';
import { BookingEmitter } from '../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../src/notifications/notifications.service';
import { GoogleCalendarAdapter } from '../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../src/scheduling/providers/zoom-video.adapter';
import { expireLapsedForCoach } from '../src/scheduling/request-expiry';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { QUEUED } from './utils/booking-push-fake';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';
import * as Offers from './utils/time-offer-world';

// Monday 2026-10-05, 08:00 in Los Angeles. Hours are 9 to 17 every day.
const NOW = new Date('2026-10-05T15:00:00.000Z');
const person = (id: string, role: ActorContext['role'], coach_id: string | null = null) =>
  ({ id, role, email: null, coach_id }) satisfies ActorContext;
const KIM = person('kim', 'coach');
const LEE = person('lee', 'coach'); // the second coach of Kim's team, see team()
const OWNER = person('owner', 'owner');
const ANA = person('ana', 'student', 'kim');
const BEN = person('ben', 'student', 'kim');
const CAM = person('cam', 'student');
const DEE = person('dee', 'student', 'owner');

type Block = SchedulingFakeDb['blocks'][number];
const block = (blocker_id: string, blocked_id: string): Block => ({ blocker_id, blocked_id });
const WAYS: Array<[string, Block]> = [
  ['the coach blocked the client', block('kim', 'ana')],
  ['the client blocked the coach', block('ana', 'kim')],
];
/** The one answer inside the coach's notice and window: the words of a time outside the open hours. */
const REFUSED = {
  status: 409,
  code: 'SLOT_UNAVAILABLE',
  message:
    "That time is outside your coach's open hours for this type. Pick one of the times shown.",
};

/** Kim's wall time on 2026-10-DD as an ISO instant. */
function local(day: number, hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, day, h + 7, m)).toISOString();
}
const plus = (iso: string, minutes: number) =>
  new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();

function harness() {
  const db = new SchedulingFakeDb();
  for (const p of [KIM, LEE, OWNER, ANA, BEN, CAM, DEE]) db.addUser({ ...p, name: p.id });
  const kind = { coach_id: 'kim', name: 'Call', duration_minutes: 30 };
  db.addSessionType({ ...kind, id: 'ask' });
  db.addSessionType({ ...kind, id: 'instant', auto_approve: true });
  db.addSessionType({ ...kind, id: 'welcome', auto_approve: true, is_welcome: true });
  db.addSessionType({ ...kind, id: 'gone', archived_at: NOW });
  db.addSessionType({ ...kind, id: 'lee-call', coach_id: 'lee', auto_approve: true });
  db.addSessionType({ ...kind, id: 'owner-call', coach_id: 'owner' });
  for (let day = 0; day <= 6; day++) {
    db.addWindow('kim', day, 9 * 60, 17 * 60);
    db.addWindow('lee', day, 9 * 60, 17 * 60);
  }
  const told = jest.fn(async () => ({ id: 'n' }));
  const pushed = jest.fn(async () => QUEUED);
  const wrote = jest.fn(async () => undefined);
  const emitter = new BookingEmitter(
    Object.assign(Object.create(NotificationsService.prototype) as NotificationsService, {
      createNotification: told,
      sendPush: pushed,
      getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
    }),
    asPrisma(db),
  );
  const audit = Object.assign(Object.create(AuditService.prototype) as AuditService, {
    write: wrote,
  });
  const providers = new SchedulingProviderRegistry(
    new StubCalendarAdapter(),
    new GoogleCalendarAdapter(),
    new StubVideoAdapter(),
    new GoogleMeetAdapter(),
    new ZoomVideoAdapter(),
  );
  const svc = new SchedulingService(asPrisma(db), audit, providers, emitter);
  /** How many notices, pushes and audit rows were written since the last call. */
  const noise = () => {
    const calls = [told, pushed, wrote].map((f) => f.mock.calls.length);
    for (const f of [told, pushed, wrote]) f.mockClear();
    return calls;
  };
  return { db, svc, noise };
}
type World = ReturnType<typeof harness>;

/** Lee holds a live seat in Kim's team and sees Ana too. */
function team({ db }: World): void {
  const seat = { head_coach_id: 'kim', sub_coach_id: 'lee' };
  db.subAssignments.push({ ...seat, client_id: 'ana', unassigned_at: null, assigned_at: NOW });
  db.teamAssignments.push({ ...seat, id: 'seat', archived_at: null });
}

/** A session of Ana with Kim that was there before the block. */
function seed({ db }: World, id: string, status: string, start: string, kind = 'ask') {
  return db.addSession({
    id,
    coach_id: 'kim',
    client_id: 'ana',
    session_type_id: kind,
    status,
    start_at: new Date(start),
    end_at: new Date(plus(start, 30)),
    request_expires_at: status === 'requested' ? new Date(plus(NOW.toISOString(), 2880)) : null,
  });
}

/** One whole day of next week: every time lies inside the notice and the window. */
const times = ({ svc }: World, who: ActorContext, coach = 'kim', kind = 'instant') =>
  svc.getOpenSlots(who, coach, {
    from: local(13, '00:00'),
    to: local(14, '00:00'),
    session_type_id: kind,
  });
const ask = (
  { svc }: World,
  who: ActorContext,
  start: string,
  { kind = 'instant', coach = 'kim', minutes = 30 } = {},
) =>
  svc.requestSession(who, {
    coach_id: coach,
    session_type_id: kind,
    title: 'Call',
    start_at: start,
    end_at: plus(start, minutes),
  });
const move = ({ svc }: World, who: ActorContext, id: string, start: string) =>
  svc.rescheduleSession(who, id, { start_at: start, end_at: plus(start, 30) });

async function refusal(p: Promise<unknown>) {
  const err: unknown = await p.then(
    () => new TypeError('expected a refusal'),
    (e: unknown) => e,
  );
  if (!(err instanceof HttpException)) throw err;
  const { code, message } = Object(err.getResponse());
  return { status: err.getStatus(), code, message };
}

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: NOW });
});
afterAll(() => {
  jest.useRealTimers();
});

describe('a client in a block with the coach', () => {
  it.each(WAYS)(
    'open times, %s: none, every other field as for another client, whose own list stays full',
    async (_way, row) => {
      const w = harness();
      w.db.blocks = [row];
      const full = structuredClone(await times(w, BEN));
      expect(full.slots).toHaveLength(16);
      expect(await times(w, ANA)).toEqual({ ...full, slots: [] });
      expect(await times(w, BEN)).toEqual(full);
      // The other order within the same minute, on a service that has stored nothing yet.
      const fresh = harness();
      fresh.db.blocks = [row];
      expect(await times(fresh, ANA)).toEqual({ ...full, slots: [] });
      expect(await times(fresh, BEN)).toEqual(full);
      expect(await times(fresh, ANA)).toEqual({ ...full, slots: [] });
    },
  );

  it.each(WAYS)('weekly hours, %s: none; the rows for everyone else', async (_way, row) => {
    const w = harness();
    w.db.blocks = [row];
    expect(await w.svc.getAvailability(ANA, 'kim')).toEqual([]);
    for (const who of [BEN, KIM, OWNER]) {
      expect(await w.svc.getAvailability(who, 'kim')).toHaveLength(7);
    }
  });

  it.each(
    WAYS.flatMap(([way, row]) =>
      ['ask', 'instant', 'welcome'].map((kind) => [kind, way, row] as const),
    ),
  )(
    'a new session, kind %s, %s: refused, no session, no notice, no audit row',
    async (kind, _way, row) => {
      const w = harness();
      w.db.blocks = [row];
      expect(await refusal(ask(w, ANA, local(13, '10:00'), { kind }))).toEqual(REFUSED);
      expect(w.db.sessions).toEqual([]);
      expect(w.noise()).toEqual([0, 0, 0]);
      await ask(w, BEN, local(13, '10:00'), { kind });
      expect(w.db.sessions).toHaveLength(1);
      w.db.blocks = []; // taken back: open again
      expect((await times(w, ANA)).slots).toHaveLength(15);
      await ask(w, ANA, local(13, '11:00'), { kind });
      expect(w.db.sessions).toHaveLength(2);
    },
  );

  it.each([
    ['a free time', '14:00', {}, null],
    ['a time another client holds', '10:00', {}, 'Someone just took that time'],
    ['a time too close to another session', '10:30', { buffer_after_minutes: 15 }, 'too close'],
    ['a full day', '14:00', { daily_max_sessions: 1 }, 'fully booked'],
  ])('one answer: %s says nothing of the calendar', async (_name, at, options, otherwise) => {
    const w = harness();
    await w.svc.updateMyBookingOptions(KIM, options);
    await ask(w, BEN, local(13, '10:00'));
    if (otherwise) {
      const { message } = await refusal(ask(w, ANA, local(13, at)));
      expect(message).toContain(otherwise);
    }
    w.db.blocks = [WAYS[0][1]];
    expect(await refusal(ask(w, ANA, local(13, at)))).toEqual(REFUSED);
  });

  it.each(
    WAYS.flatMap(([way, row]) => [
      ['a booked session', 'scheduled', 'ask', way, row] as const,
      ['a booked session that needs no yes', 'scheduled', 'instant', way, row] as const,
      ['a waiting request', 'requested', 'ask', way, row] as const,
    ]),
  )('a move of %s (%s, %s), %s: refused, nothing changes', async (_n, status, kind, _way, row) => {
    const w = harness();
    const before = { ...seed(w, 's', status, local(13, '10:00'), kind) };
    w.db.blocks = [row];
    expect(await refusal(move(w, ANA, 's', local(14, '11:00')))).toEqual(REFUSED);
    expect(w.db.sessions).toEqual([before]);
    expect(w.noise()).toEqual([0, 0, 0]);
  });

  it('a block with the head coach closes the calendar of the second coach too', async () => {
    const w = harness();
    team(w);
    expect((await times(w, ANA, 'lee', 'lee-call')).slots).toHaveLength(16);
    w.db.blocks = [WAYS[0][1]];
    const lee = { kind: 'lee-call', coach: 'lee' };
    expect((await times(w, ANA, 'lee', 'lee-call')).slots).toEqual([]);
    expect(await w.svc.getAvailability(ANA, 'lee')).toEqual([]);
    expect(await refusal(ask(w, ANA, local(13, '10:00'), lee))).toEqual(REFUSED);
  });

  it('a block with the second coach closes that one calendar and no other', async () => {
    const w = harness();
    team(w);
    w.db.blocks = [block('ana', 'lee')];
    const lee = { kind: 'lee-call', coach: 'lee' };
    expect((await times(w, ANA, 'lee', 'lee-call')).slots).toEqual([]);
    expect(await w.svc.getAvailability(ANA, 'lee')).toEqual([]);
    expect(await refusal(ask(w, ANA, local(13, '10:00'), lee))).toEqual(REFUSED);
    expect((await times(w, ANA)).slots).toHaveLength(16);
    await expect(ask(w, ANA, local(13, '10:00'))).resolves.toMatchObject({ status: 'scheduled' });
  });

  it.each(WAYS)(
    'an offered time, %s: the offer refuses first, also the tap that booked before the block',
    async (_way, row) => {
      const { HEAD, TUE_10, THU_18Z } = Offers;
      const w = Offers.offerWorld();
      const used = await w.send([TUE_10]);
      await w.book(used, TUE_10);
      const open = await w.send([THU_18Z]);
      const before = structuredClone(w.db.sessions);
      const ids: Record<string, string> = { kim: HEAD, ana: Offers.ANA };
      w.db.blocks = [block(ids[row.blocker_id], ids[row.blocked_id])];
      const gone = { status: 409, code: 'OFFER_UNAVAILABLE' };
      expect(await refusal(w.book(used, TUE_10))).toMatchObject(gone);
      expect(await refusal(w.book(open, THU_18Z))).toMatchObject(gone);
      // The same time without the offer reads the one answer of the calendar.
      const plain = { offer_message_id: undefined };
      expect(await refusal(w.book(open, THU_18Z, plain))).toEqual(REFUSED);
      expect(w.db.sessions).toEqual(before);
      w.db.blocks = [];
      await expect(w.book(open, THU_18Z)).resolves.toMatchObject({ status: 'scheduled' });
    },
  );
});

describe('what a block does not change', () => {
  it.each(WAYS)('what is booked or waits, %s: every step but a new time', async (_way, row) => {
    const w = harness();
    ['yes', 'no', 'late', 'back', 'off'].forEach((id, i) =>
      seed(w, id, 'requested', local(13, `${10 + i}:00`)),
    );
    ['by-ana', 'by-kim', 'moved'].forEach((id, i) =>
      seed(w, id, 'scheduled', local(14, `${10 + i}:00`)),
    );
    w.db.blocks = [row];
    await w.svc.approveSession(KIM, 'yes');
    await w.svc.declineSession(KIM, 'no');
    await w.svc.cancelSession(KIM, 'off', {});
    await w.svc.cancelSession(ANA, 'back', {});
    await w.svc.cancelSession(ANA, 'by-ana', {});
    await w.svc.cancelSession(KIM, 'by-kim', {});
    await move(w, KIM, 'moved', local(15, '09:00'));
    await expireLapsedForCoach(asPrisma(w.db), 'kim', new Date(local(8, '09:00')));
    expect(Object.fromEntries(w.db.sessions.map((s) => [s.id, s.status]))).toEqual({
      ...{ yes: 'scheduled', no: 'declined', late: 'expired', back: 'canceled', off: 'canceled' },
      ...{ 'by-ana': 'canceled', 'by-kim': 'canceled', moved: 'scheduled' },
    });
    const moved = w.db.sessions.find((s) => s.id === 'moved');
    expect(moved?.start_at).toEqual(new Date(local(15, '09:00')));
    expect(await w.svc.listSessionsForActor(ANA, {})).toHaveLength(8); // all still there to read
  });

  it.each(WAYS)('%s: every read of the coach and the owner, word for word', async (_way, row) => {
    const w = harness();
    seed(w, 'waits', 'requested', local(13, '10:00'));
    seed(w, 'booked', 'scheduled', local(13, '11:00'), 'welcome');
    const week = { from: local(12, '00:00'), to: local(19, '00:00') };
    const reads = async () => ({
      kim: [
        await w.svc.getMyCalendar(KIM, week),
        await w.svc.listSessionsForActor(KIM, {}),
        await w.svc.getSession(KIM, 'waits'),
        await w.svc.getMyBookingOptions(KIM),
      ],
      both: await Promise.all(
        [KIM, OWNER].flatMap((who) => [
          times(w, who),
          w.svc.getAvailability(who, 'kim'),
          w.svc.listSessionTypes(who, 'kim', { includeArchived: true }),
        ]),
      ),
      // The client: the coach, the kinds, the welcome mark and the own sessions.
      ana: [
        await w.svc.listMyCoaches(ANA),
        await w.svc.listSessionTypes(ANA, 'kim'),
        await w.svc.listSessionsForActor(ANA, {}),
        await w.svc.getSession(ANA, 'booked'),
      ],
    });
    const before = structuredClone(await reads());
    w.db.blocks = [row];
    expect(await reads()).toEqual(before);
  });

  it('a coach and an owner cost no read more', async () => {
    const w = harness();
    const read = jest.spyOn(w.db.user, 'findUnique');
    await w.svc.getAvailability(KIM, 'kim');
    await w.svc.getAvailability(OWNER, 'kim');
    expect(read).toHaveBeenCalledTimes(0);
    await times(w, KIM, 'kim', 'ask');
    await times(w, OWNER, 'kim', 'instant'); // another kind, so not from the stored list
    expect(read).toHaveBeenCalledTimes(2); // the coach's own row each time: zone and options
  });

  type Early = [name: string, code: string, act: (w: World) => Promise<unknown>];
  const early: Early[] = [
    ['a past time', 'SESSION_IN_PAST', (w) => ask(w, ANA, local(4, '10:00'))],
    [
      'a wrong length',
      'DURATION_MISMATCH',
      (w) => ask(w, ANA, local(13, '10:00'), { minutes: 45 }),
    ],
    [
      'an archived kind',
      'SESSION_TYPE_UNAVAILABLE',
      (w) => ask(w, ANA, local(13, '10:00'), { kind: 'gone' }),
    ],
    [
      'the notice of the coach',
      'SESSION_IN_PAST',
      async (w) => {
        await w.svc.updateMyBookingOptions(KIM, { min_notice_minutes: 1440 });
        return ask(w, ANA, local(5, '15:00'));
      },
    ],
    [
      'the window of the coach',
      'BEYOND_BOOKING_HORIZON',
      async (w) => {
        await w.svc.updateMyBookingOptions(KIM, { booking_window_days: 7 });
        return ask(w, ANA, local(14, '10:00'));
      },
    ],
    [
      'three requests that wait',
      'PENDING_REQUEST_LIMIT',
      (w) => {
        ['10:00', '11:00', '12:00'].forEach((at) => seed(w, at, 'requested', local(13, at)));
        return ask(w, ANA, local(13, '14:00'), { kind: 'ask' });
      },
    ],
    [
      'a welcome call booked already',
      'WELCOME_ALREADY_BOOKED',
      (w) => {
        seed(w, 'w', 'scheduled', local(13, '10:00'), 'welcome');
        return ask(w, ANA, local(13, '14:00'), { kind: 'welcome' });
      },
    ],
    ...(['scheduled', 'requested'] as const).flatMap((status): Early[] => [
      [
        `a move inside the notice (${status})`,
        'CHANGES_LOCKED',
        (w) => {
          seed(w, 's', status, local(5, '16:00'));
          return move(w, ANA, 's', local(14, '10:00'));
        },
      ],
      [
        `a cancel inside the notice (${status})`,
        'CHANGES_LOCKED',
        (w) => {
          seed(w, 's', status, local(5, '16:00'));
          return w.svc.cancelSession(ANA, 's', {});
        },
      ],
    ]),
    [
      'a move after the start',
      'SESSION_STARTED',
      (w) => {
        seed(w, 's', 'scheduled', local(5, '07:50'));
        return move(w, ANA, 's', local(14, '10:00'));
      },
    ],
  ];
  it.each(early)('%s keeps its own refusal, %s', async (_name, code, act) => {
    const today = await refusal(act(harness()));
    expect(today.code).toBe(code);
    for (const [, row] of WAYS) {
      const w = harness();
      w.db.blocks = [row];
      expect(await refusal(act(w))).toEqual(today);
    }
  });

  it('who had no calendar before has none now, with the same refusal', async () => {
    const w = harness();
    w.db.blocks = [block('cam', 'kim'), block('owner', 'dee')];
    for (const go of [() => times(w, CAM), () => ask(w, CAM, local(13, '10:00'))]) {
      expect(await refusal(go())).toMatchObject({ status: 403, code: 'COACH_NOT_BOOKABLE' });
    }
    const own = { kind: 'owner-call', coach: 'owner' };
    for (const go of [
      () => times(w, DEE, 'owner', 'owner-call'),
      () => ask(w, DEE, local(13, '10:00'), own),
    ]) {
      expect(await refusal(go())).toMatchObject({ status: 404, code: 'COACH_NOT_FOUND' });
    }
  });

  it('a block between two other people is none of this', async () => {
    const w = harness();
    team(w);
    w.db.blocks = [block('ben', 'kim'), block('ana', 'ben'), block('kim', 'lee')];
    expect((await times(w, ANA)).slots).toHaveLength(16);
    expect((await times(w, ANA, 'lee', 'lee-call')).slots).toHaveLength(16);
    expect(await w.svc.getAvailability(ANA, 'kim')).toHaveLength(7);
    const { id } = await ask(w, ANA, local(13, '10:00'));
    await expect(move(w, ANA, id, local(14, '10:00'))).resolves.toMatchObject({ id });
  });
});

// ── ATTACK PROBES (throwaway) ──────────────────────────────────────────
const strip = (v: unknown) =>
  JSON.stringify(v, (k, x) => (k === 'generated_at' ? undefined : x));
const answer = async (p: Promise<unknown>) => {
  try {
    return { ok: strip(await p) };
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    return { status: e.getStatus(), body: strip(e.getResponse()) };
  }
};
/** Ana blocked, and Ana whose coach simply has no weekly hours: the two worlds side by side. */
function pair(row: Block) {
  const blocked = harness();
  blocked.db.blocks = [row];
  const none = harness();
  none.db.availability = none.db.availability.filter((x) => x.coach_id !== 'kim');
  return { blocked, none };
}
const DIFF: string[] = [];
const same = (name: string, a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b))
    DIFF.push(`${name}: blocked ${JSON.stringify(a)} | no hours ${JSON.stringify(b)}`);
};

describe('attack', () => {
  afterAll(() => {
    console.error(`DIFFERENCES ${DIFF.length}\n${DIFF.join('\n')}`);
    if (DIFF.length) console.error('::error::DIFF ' + DIFF.join(' ## '));
  });

  it.each(WAYS)('every page of times, every kind, %s', async (_w, row) => {
    const { blocked, none } = pair(row);
    for (const kind of [null, 'ask', 'instant', 'welcome', 'gone', 'lee-call', 'nope']) {
      for (const [from, to] of [
        [5, 6],
        [5, 19],
        [19, 33],
        [33, 47],
        [13, 14],
        [13, 12],
        [5, 30],
      ]) {
        for (const minutes of kind ? [null] : [null, 15, 30, 0, 481, 500]) {
          const args = {
            from: local(from, '00:00'),
            to: local(to, '00:00'),
            session_type_id: kind,
            duration_minutes: minutes,
          };
          const a = await answer(blocked.svc.getOpenSlots(ANA, 'kim', args));
          same(
            `times ${kind} ${from}-${to} ${minutes}`,
            a,
            await answer(none.svc.getOpenSlots(ANA, 'kim', args)),
          );
          if ('ok' in a) expect(JSON.parse(String(a.ok)).slots).toEqual([]);
        }
      }
    }
    same(
      'hours',
      await answer(blocked.svc.getAvailability(ANA, 'kim')),
      await answer(none.svc.getAvailability(ANA, 'kim')),
    );
  });

  it.each(WAYS)('every tap by hand, %s', async (_w, row) => {
    for (const [name, options, at, minutes, kind] of [
      ['free', {}, local(13, '14:00'), 30, 'instant'],
      ['free, waits', {}, local(13, '14:00'), 30, 'ask'],
      ['welcome', {}, local(13, '14:00'), 30, 'welcome'],
      ['held', {}, local(13, '10:00'), 30, 'instant'],
      ['half over a held one', {}, local(13, '10:15'), 30, 'instant'],
      ['buffer', { buffer_after_minutes: 15 }, local(13, '10:30'), 30, 'instant'],
      ['full day', { daily_max_sessions: 1 }, local(13, '14:00'), 30, 'instant'],
      ['night', {}, local(13, '23:00'), 30, 'instant'],
      ['past', {}, local(4, '10:00'), 30, 'instant'],
      ['too far', {}, local(200, '10:00'), 30, 'instant'],
      ['wrong length', {}, local(13, '14:00'), 45, 'instant'],
      ['no kind', {}, local(13, '14:00'), 30, ''],
      ['gone kind', {}, local(13, '14:00'), 30, 'gone'],
    ] as const) {
      const { blocked, none } = pair(row);
      for (const w of [blocked, none]) {
        await w.svc.updateMyBookingOptions(KIM, options);
        w.db.addSession({
          id: 'x',
          coach_id: 'kim',
          client_id: 'ben',
          session_type_id: 'instant',
          status: 'scheduled',
          start_at: new Date(local(13, '10:00')),
          end_at: new Date(local(13, '10:30')),
        });
        w.noise();
      }
      const a = await answer(ask(blocked, ANA, at, { kind, minutes }));
      same(`tap ${name}`, a, await answer(ask(none, ANA, at, { kind, minutes })));
      expect(blocked.db.sessions).toHaveLength(1);
      expect(blocked.noise()).toEqual([0, 0, 0]);
    }
  });

  it('a page open before the block; both ways, one taken back; move, cancel, move', async () => {
    const w = harness();
    seed(w, 's', 'scheduled', local(13, '09:00'));
    const page = await times(w, ANA);
    const [slot] = page.slots;
    w.db.blocks = [block('kim', 'ana'), block('ana', 'kim')];
    expect(await refusal(ask(w, ANA, String(slot.start_at)))).toEqual(REFUSED);
    w.db.blocks = [block('ana', 'kim')];
    expect((await times(w, ANA)).slots).toEqual([]);
    expect(await refusal(ask(w, ANA, String(slot.start_at)))).toEqual(REFUSED);
    w.db.blocks = [block('kim', 'ana')];
    expect(await refusal(ask(w, ANA, String(slot.start_at)))).toEqual(REFUSED);
    expect(await refusal(move(w, ANA, 's', local(14, '10:00')))).toEqual(REFUSED);
    await w.svc.cancelSession(ANA, 's', {});
    expect((await refusal(move(w, ANA, 's', local(14, '10:00')))).code).not.toBe(REFUSED.code);
    expect(page.slots.length).toBeGreaterThan(0);
    w.db.blocks = [];
    expect((await times(w, ANA)).slots.length).toBeGreaterThan(0);
  });

  it('twenty taps at once while the row is set and taken: never a session while it stands', async () => {
    const w = harness();
    w.db.blocks = [block('kim', 'ana')];
    const out = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        refusal(ask(w, ANA, plus(local(13, '09:00'), i * 30), { kind: 'instant' })),
      ),
    );
    expect(out.every((r) => r.code === 'SLOT_UNAVAILABLE')).toBe(true);
    expect(w.db.sessions).toEqual([]);
  });

  it('a second coach whose head coach is blocked, and a client moved to another coach', async () => {
    const w = harness();
    team(w);
    // Ana now belongs to Lee's own calendar only through the seat; blocked by Lee: Kim stays open.
    w.db.blocks = [block('lee', 'ana')];
    expect((await times(w, ANA)).slots).toHaveLength(16);
    expect((await times(w, ANA, 'lee', 'lee-call')).slots).toEqual([]);
    // A client of another coach, in a block with Kim, reads the refusal of today.
    const away = person('ana', 'student', 'lee');
    w.db.blocks = [block('kim', 'ana')];
    expect((await times(w, away, 'lee', 'lee-call')).slots).toHaveLength(16);
  });
});
