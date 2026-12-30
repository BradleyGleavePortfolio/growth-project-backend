/**
 * COACH-ZONE-BE, live on the replayed migration chain: a coach's calendar runs
 * on the coach's own clock. The zone is a wall clock that stays: the first one
 * the phone gives is kept, a later one never moves it, the coach can change it.
 *
 * Real: the sign-up, the save of the phone's zone, the calendar over HTTP and
 * every reader. Runs in the rls-live-tests job on a superuser copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import type { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { AdminService } from '../../src/admin/admin.service';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { AuditService } from '../../src/audit/audit.service';
import {
  AnthropicHandle,
  type AnthropicMessagesClient,
} from '../../src/ai-egress/ai-egress.service';
import type { AppleVerifierService } from '../../src/auth/apple-verifier.service';
import { AuthService } from '../../src/auth/auth.service';
import type { GoogleVerifierService } from '../../src/auth/google-verifier.service';
import { ChurnInterventionService } from '../../src/coach/command-center/churn-intervention.service';
import type { EmailService } from '../../src/email/email.service';
import { CoachCodeToolsService } from '../../src/invite-codes/coach-code-tools.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { resolveRecipientTimeZone } from '../../src/notifications/recipient-timezone';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { TimeOffersService } from '../../src/scheduling/time-offer';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { openScheduling } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      signUp: async (asked: { options: { data: object } }) => {
        const user = { id: randomUUID(), identities: [{}], user_metadata: asked.options.data };
        return { data: { user }, error: null };
      },
    },
  }),
}));

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-zone-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const [NEW_YORK, CHICAGO, DENVER] = ['America/New_York', 'America/Chicago', 'America/Denver'];
const [HONOLULU, LOS_ANGELES] = ['Pacific/Honolulu', 'America/Los_Angeles'];
const REFUSAL = 'Time zone must be a city the calendar knows, such as America/New_York.';
const DAY = 24 * 60 * 60 * 1000;
/** Hours of every day from 9 to 5, as the page for them sends it. */
const NINE_TO_FIVE = [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
  day_of_week,
  start_minute: 9 * 60,
  end_minute: 17 * 60,
}));
/** What the clock on the wall shows there, read without the code under test. */
const wall = (at: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' })
    .format(new Date(at))
    .replace(/\s/g, ' ');

(DB_URL ? describe : describe.skip)("a coach's calendar runs on the coach's own clock", () => {
  const statements: string[] = [];
  const prisma = new PrismaService({
    // Saves that meet need a connection each.
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const audit = fakeOf<AuditService>({
    write: async () => undefined,
    writeTx: async () => undefined,
  });
  const analytics = fakeOf<AnalyticsService>({ capture: () => undefined });
  const codes = new InviteCodesService(prisma, analytics, fakeOf<EmailService>({}), audit);
  const tools = new CoachCodeToolsService(prisma, codes, audit);
  const phone = new NotificationsService(prisma);
  const admin = new AdminService(prisma, analytics, audit);
  let server: Awaited<ReturnType<typeof openScheduling>>;

  const signUp = async (name: string, intended_role: 'coach' | 'client') => {
    const auth = new AuthService(
      prisma,
      codes,
      analytics,
      audit,
      fakeOf<AppleVerifierService>({}),
      fakeOf<GoogleVerifierService>({}),
    );
    const email = `${name.toLowerCase()}-${randomUUID()}@example.test`;
    return (await auth.register({ email, password: 'Aa1!aaaa', name, intended_role })).user_id;
  };
  const joins = (client: string, coach_id: string) =>
    prisma.user.update({ where: { id: client }, data: { coach_id } });
  /** The zone that stands in the coach's profile. */
  const home = async (user_id: string) =>
    (await prisma.coachProfile.findUnique({ where: { user_id } }))?.timezone;
  const put = (user_id: string, timezone: string | null) =>
    prisma.coachProfile.update({ where: { user_id }, data: { timezone } });
  const kindOf = async (coach_id: string) => {
    const data = { coach_id, name: 'Strength', duration_minutes: 60, auto_approve: true };
    return (await prisma.sessionType.create({ data })).id;
  };
  const hours = async (coach: string) => {
    const body = { windows: NINE_TO_FIVE };
    expect((await server.call('POST', `coaches/${coach}/availability`, coach, body)).status).toBe(
      200,
    );
  };
  const openTimes = async (coach: string, who: string, day: string, days = 1) => {
    const from = new Date(`${day}T08:00:00.000Z`);
    const to = new Date(from.getTime() + days * DAY);
    const query = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
    const { status, body } = await server.call('GET', `coaches/${coach}/open-slots?${query}`, who);
    expect(status).toBe(200);
    return body as { timezone: string; slots: Array<{ start_at: string; end_at: string }> };
  };
  /** That day as a client in Chicago reads it: the first start and the last end. */
  const offered = async (coach: string, who: string, day: string) => {
    const { slots } = await openTimes(coach, who, day);
    return [wall(slots[0].start_at, CHICAGO), wall(slots[slots.length - 1].end_at, CHICAGO)];
  };
  /** The day that the draft for a quiet client names for their last check-in. */
  const checkInDay = async (coach: string, client: string) => {
    const create = jest.fn(async (_sent: { system: string }) => ({
      content: [{ type: 'text', text: 'How was your week?' }],
    }));
    const drafts = new ChurnInterventionService(
      prisma,
      fakeOf<PtmService>({ getLatestPrediction: async () => null }),
      fakeOf<ConfigService>({ get: () => undefined }),
      grantAllEgress(),
      undefined,
      AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>({ messages: { create } })),
    );
    await drafts.generateChurnDraft(coach, client, { idempotency_key: randomUUID() });
    return /check-in was on (\S+)\. /.exec(create.mock.calls[0][0].system)?.[1];
  };
  const options = (coach: string, change?: object) =>
    server.call(change ? 'PATCH' : 'GET', 'coach/booking-options', coach, change);

  beforeAll(async () => {
    // Only the date is held still: Monday, March 8, 2027.
    jest.useFakeTimers({
      now: new Date('2027-03-08T15:00:00.000Z'),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'queueMicrotask',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    Reflect.apply(prisma.$on, prisma, [
      'query',
      (e: { query: string }) => void statements.push(e.query),
    ]);
    server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), []);
  });
  afterAll(async () => {
    await server?.close();
    jest.useRealTimers();
    await prisma.$disconnect();
  });

  describe('Kim lives in New York, the client Ana in Chicago', () => {
    let kim: string;
    let ana: string;
    let bo: string;
    let strength: string;

    it('Kim signs up, the phone gives its zone, hours 9 to 5: Ana reads 8 AM to 4 PM', async () => {
      kim = await signUp('Kim', 'coach');
      await phone.setTimeZone(kim, NEW_YORK, 'device');
      await hours(kim);
      strength = await kindOf(kim);
      [ana, bo] = [await signUp('Ana', 'client'), await signUp('Bo', 'client')];
      await Promise.all([joins(ana, kim), joins(bo, kim), phone.setTimeZone(ana, CHICAGO)]);
      expect(await offered(kim, ana, '2027-03-11')).toEqual(['8:00 AM', '4:00 PM']);
      expect(await home(kim)).toBe(NEW_YORK);
    });

    it("a week in Honolulu: the same open times, and Kim's own notices follow the phone", async () => {
      jest.setSystemTime(new Date('2027-03-09T15:00:00.000Z'));
      await phone.setTimeZone(kim, HONOLULU, 'device');
      expect(await offered(kim, ana, '2027-03-11')).toEqual(['8:00 AM', '4:00 PM']);
      expect(await home(kim)).toBe(NEW_YORK);
      expect(await resolveRecipientTimeZone(prisma, kim)).toBe(HONOLULU);
      expect(await resolveRecipientTimeZone(prisma, ana)).toBe(CHICAGO);
      expect(await resolveRecipientTimeZone(prisma, bo)).toBe(NEW_YORK);
    });

    it.each([
      ['March 14', '2027-03-10', ['03-13', '03-14', '03-15'], [14, 13, 13]],
      ['November 7', '2027-11-01', ['11-06', '11-07', '11-08'], [13, 14, 14]],
    ])('the clocks change on %s, 2027: 9 to 5 stays 9 to 5', async (_day, now, days, utc) => {
      jest.setSystemTime(new Date(`${now}T15:00:00.000Z`));
      for (const [i, day] of days.entries()) {
        const { slots } = await openTimes(kim, ana, `2027-${day}`);
        expect(slots[0].start_at).toBe(`2027-${day}T${utc[i]}:00:00.000Z`);
        expect(await offered(kim, ana, `2027-${day}`)).toEqual(['8:00 AM', '4:00 PM']);
      }
    });

    it('the open times cost one statement more than before, for a day and for two weeks', async () => {
      const cost = async (days: number) => {
        statements.length = 0;
        await openTimes(kim, ana, '2027-11-15', days);
        const phones = statements.filter((q) => q.includes('"NotificationPreferences"'));
        return { all: statements.length, phones: phones.length };
      };
      const day = await cost(1);
      expect(day.phones).toBe(1);
      expect(await cost(14)).toEqual(day);
    });

    it('Kim moves to Denver and says so: the hours go along, nothing that was agreed moves', async () => {
      // November 9 to 11: a session of Ana, a row of three weeks, two offered times. All at 9 in New York.
      const nine = (day: number) => `2027-11-${day < 10 ? '0' : ''}${day}T14:00:00.000Z`;
      const session = { coach_id: kim, session_type_id: strength, title: 'Strength' };
      const times = { start_at: nine(9), end_at: '2027-11-09T15:00:00.000Z' };
      const booked = await server.post('sessions', { ...session, ...times }, ana);
      const row = { id: randomUUID(), client_id: ana, session_type_id: strength };
      const press = await server.book({ ...row, starts: [nine(10), nine(17), nine(24)] }, kim);
      expect([booked.status, press.status, press.body.count]).toEqual([201, 201, 3]);
      const { body, card } = await new TimeOffersService(prisma).prepare(
        { id: kim, role: 'coach' },
        { coachId: kim, clientId: ana },
        { session_type_id: strength, starts: [nine(11), '2027-11-11T19:00:00.000Z'] },
      );
      await prisma.coachMessage.create({
        data: { coach_id: kim, client_id: ana, sender_id: kim, body, card: { create: card } },
      });
      const agreed = async () => ({
        sessions: await prisma.coachingSession.findMany({
          where: { coach_id: kim },
          select: { id: true, start_at: true, end_at: true, status: true, series_id: true },
          orderBy: { start_at: 'asc' },
        }),
        offers: await prisma.coachMessageCard.findMany({ where: { message: { coach_id: kim } } }),
      });
      const before = await agreed();
      expect([before.sessions.length, before.offers.length]).toEqual([4, 1]);
      expect(await offered(kim, ana, '2027-11-12')).toEqual(['8:00 AM', '4:00 PM']);

      const saved = await options(kim, { time_zone: DENVER });
      expect([saved.status, saved.body.time_zone]).toEqual([200, DENVER]);

      expect(await offered(kim, ana, '2027-11-12')).toEqual(['10:00 AM', '6:00 PM']);
      expect(await agreed()).toEqual(before);
      await phone.setTimeZone(kim, HONOLULU, 'device');
      expect((await options(kim)).body.time_zone).toBe(DENVER);
    });
  });

  /**
   * A coach whose rows stand as given, from before this rule, with one client
   * who never gave a zone, and what every reader takes for the coach's clock.
   */
  describe('every reader of the clock asks the same question', () => {
    type Given = { profile?: string; phone?: string; row?: string };
    const cases: Array<[string, Given, string, string | null]> = [
      [
        'the zone of the profile, not the phone',
        { profile: DENVER, phone: HONOLULU },
        DENVER,
        DENVER,
      ],
      ['no zone in the profile: the one the phone gave', { phone: NEW_YORK }, NEW_YORK, NEW_YORK],
      [
        'words that are no zone in the profile',
        { profile: 'Eastern', phone: NEW_YORK },
        NEW_YORK,
        NEW_YORK,
      ],
      ['a row that nobody gave a zone for', { row: 'Asia/Tokyo' }, LOS_ANGELES, null],
      ['nothing at all', {}, LOS_ANGELES, null],
    ];
    it.each(cases)('%s', async (_name, given, clock, notice) => {
      jest.setSystemTime(new Date('2027-03-08T15:00:00.000Z'));
      const [coach, client] = [await signUp('Lee', 'coach'), await signUp('Cal', 'client')];
      await joins(client, coach);
      await hours(coach);
      const kind = await kindOf(coach);
      await put(coach, given.profile ?? null);
      const timezone = given.phone ?? given.row;
      const timezone_updated_at = given.phone ? new Date() : null;
      if (timezone) {
        const data = { user_id: coach, timezone, timezone_updated_at };
        await prisma.notificationPreferences.create({ data });
      }
      const times = await openTimes(coach, client, '2027-03-11');
      const { start_at, end_at } = times.slots[0];
      const ask = { coach_id: coach, session_type_id: kind, title: 'Strength', start_at, end_at };
      const booked = await server.post('sessions', ask, client);
      const guest = await signUp('Gil', 'client');
      // 2:30 AM in New York and 0:30 AM in Denver, still the day before in Los Angeles and Honolulu.
      const logged_at = new Date('2027-03-08T07:30:00.000Z');
      const checkIn = { user_id: client, date: logged_at, logged_at, soreness: 2 };
      await prisma.checkIn.create({ data: checkIn });
      expect({
        open_times: times.timezone,
        first_start: wall(start_at, clock),
        booked: booked.status,
        my_coaches: (await server.call('GET', 'my-coaches', client)).body[0].timezone,
        booking_options: (await options(coach)).body.time_zone,
        signups: (await tools.signups(coach, 1)).timezone,
        draft: await checkInDay(coach, client),
        notice_to_the_client: await resolveRecipientTimeZone(prisma, client),
        notice_of_the_booking: await resolveRecipientTimeZone(prisma, guest, booked.body.id),
      }).toEqual({
        open_times: clock,
        first_start: '9:00 AM',
        booked: 201,
        my_coaches: clock,
        booking_options: clock,
        signups: clock,
        draft: clock === LOS_ANGELES ? '2027-03-07' : '2027-03-08',
        notice_to_the_client: notice,
        notice_of_the_booking: notice,
      });
    });
  });

  describe('the zone that is kept', () => {
    it('two first zones in the same second: one stands, and a third does not move it', async () => {
      for (let i = 0; i < 5; i++) {
        const coach = await signUp('Lee', 'coach');
        await Promise.all([phone.setTimeZone(coach, NEW_YORK), phone.setTimeZone(coach, DENVER)]);
        const kept = await home(coach);
        expect([NEW_YORK, DENVER]).toContain(kept);
        await phone.setTimeZone(coach, HONOLULU);
        expect(await home(coach)).toBe(kept);
      }
    });

    it('a zone that is written while the phone gives one stands', async () => {
      const coach = await signUp('Lee', 'coach');
      let late: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await tx.coachProfile.update({ where: { user_id: coach }, data: { timezone: DENVER } });
        late = phone.setTimeZone(coach, HONOLULU);
        // Until the phone's save waits for this one, or is through.
        const waits = () => prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        for (let i = 0; i < 40 && (await waits()).length === 0; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
      });
      await late;
      expect(await home(coach)).toBe(DENVER);
    });

    it("the admin's zone stands; without one, the zone given as a client is home", async () => {
      const [boss, mia, noa] = [
        await signUp('Olly', 'client'),
        await signUp('Mia', 'client'),
        await signUp('Noa', 'client'),
      ];
      for (const person of [mia, noa]) await phone.setTimeZone(person, CHICAGO);
      await admin.promoteUser(boss, mia, 'coach', { timezone: DENVER });
      await admin.promoteUser(boss, noa, 'coach');
      for (const person of [mia, noa]) await phone.setTimeZone(person, HONOLULU);
      expect([await home(mia), await home(noa)]).toEqual([DENVER, CHICAGO]);
    });

    it('from the settings too, and not over the zone the phone gave before', async () => {
      const [first, later] = [await signUp('Lee', 'coach'), await signUp('Lou', 'coach')];
      await phone.updatePreferences(first, { message_push: false });
      expect(await home(first)).toBeNull();
      await phone.updatePreferences(first, { timezone: NEW_YORK });
      expect(await home(first)).toBe(NEW_YORK);
      await phone.setTimeZone(later, CHICAGO);
      await put(later, null);
      await phone.updatePreferences(later, { timezone: HONOLULU });
      expect(await home(later)).toBe(CHICAGO);
    });

    it("one save: when the phone's zone cannot be kept, the calendar has none either", async () => {
      const coach = await signUp('Lee', 'coach');
      // The database takes 'device' or 'settings' as the source, and quiet hours as text.
      const source = Reflect.apply(phone.setTimeZone, phone, [coach, NEW_YORK, 'gps']);
      await expect(source).rejects.toThrow();
      const change = { timezone: NEW_YORK, quiet_hours_start: 22 };
      await expect(
        Reflect.apply(phone.updatePreferences, phone, [coach, change]),
      ).rejects.toThrow();
      expect(await home(coach)).toBeNull();
    });

    it('a client: nothing, also with a profile from the days as a coach', async () => {
      const [ana, former] = [await signUp('Ana', 'client'), await signUp('Fay', 'coach')];
      await prisma.user.update({ where: { id: former }, data: { role: 'student' } });
      await Promise.all([phone.setTimeZone(ana, CHICAGO), phone.setTimeZone(former, CHICAGO)]);
      expect([await home(ana), await home(former)]).toEqual([undefined, null]);
    });
  });

  describe('time_zone in the booking options', () => {
    it.each(['Denver', 'UTC', '', null, 7])('%j is refused in one sentence', async (time_zone) => {
      const coach = await signUp('Lee', 'coach');
      await phone.setTimeZone(coach, NEW_YORK);
      const { status, body } = await options(coach, { time_zone, buffer_after_minutes: 15 });
      expect([status, body.code, body.message]).toEqual([400, 'INVALID_BOOKING_OPTIONS', REFUSAL]);
      const now = (await options(coach)).body;
      expect([now.time_zone, now.buffer_after_minutes]).toEqual([NEW_YORK, 0]);
    });

    it('a change of another option keeps the zone, and sets none', async () => {
      const [coach, bare] = [await signUp('Lee', 'coach'), await signUp('Lou', 'coach')];
      await phone.setTimeZone(coach, NEW_YORK);
      for (const id of [coach, bare]) {
        expect((await options(id, { buffer_after_minutes: 15 })).status).toBe(200);
      }
      expect([await home(coach), await home(bare)]).toEqual([NEW_YORK, null]);
      const { time_zone, defaults, limits } = (await options(bare)).body;
      expect(time_zone).toBe(LOS_ANGELES);
      expect([...Object.keys(defaults), ...Object.keys(limits)]).not.toContain('time_zone');
    });
  });
});
