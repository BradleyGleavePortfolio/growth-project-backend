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
import { TeamService } from '../../src/team/team.service';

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

(DB_URL ? describe : describe.skip)('LO walk', () => {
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


  const clock = (at: string | Date, timeZone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(at)).replace(',', '');
  const say = (line: string) => process.stdout.write(`LO ${line}\n`);
  /** What each reader names as the clock of this coach. */
  const clocks = async (coach: string, client: string, day: string) => {
    const from = `${day}T08:00:00.000Z`;
    const to = new Date(new Date(from).getTime() + DAY).toISOString();
    const range = new URLSearchParams({ from, to });
    const [week, month, mine, opts] = [
      await server.call('GET', `coach/calendar?${range}`, coach),
      await server.call('GET', `coach/calendar/month?${range}`, coach),
      await server.call('GET', 'my-coaches', client),
      await options(coach),
    ];
    expect([week.status, month.status, mine.status, opts.status]).toEqual([200, 200, 200, 200]);
    const all = [
      (await openTimes(coach, client, day)).timezone,
      (await openTimes(coach, coach, day)).timezone,
      week.body.timezone,
      month.body.timezone,
      mine.body.find((c: { coach_id: string }) => c.coach_id === coach).timezone,
      opts.body.time_zone,
      (await tools.signups(coach, 7)).timezone,
    ];
    return [...new Set(all)];
  };

  const SYDNEY = 'Australia/Sydney';

  it.each([
    ['America/New_York', ['2027-03-12', '2027-03-15', '2027-11-05', '2027-11-08']],
    ['America/Phoenix', ['2027-03-12', '2027-03-15', '2027-11-05', '2027-11-08']],
    ['Europe/London', ['2027-03-12', '2027-03-15', '2027-03-26', '2027-03-29', '2027-10-29', '2027-11-01', '2027-11-08']],
    [SYDNEY, ['2027-03-12', '2027-03-15', '2027-04-02', '2027-04-06', '2027-10-01', '2027-10-05', '2027-11-08']],
    ['Asia/Kathmandu', ['2027-03-12', '2027-03-15', '2027-11-08']],
    ['America/St_Johns', ['2027-03-12', '2027-03-14', '2027-11-07', '2027-11-08']],
  ])('LO1 coach in %s: 9 to 5 on that wall on every side of every change', async (zone, days) => {
    jest.setSystemTime(new Date('2027-03-01T15:00:00.000Z'));
    const [coach, client] = [await signUp('Una', 'coach'), await signUp('Bo', 'client')];
    await phone.setTimeZone(coach, zone, 'device');
    await phone.setTimeZone(client, SYDNEY, 'device');
    await joins(client, coach);
    await hours(coach);
    for (const day of days) {
      jest.setSystemTime(new Date(new Date(`${day}T00:00:00.000Z`).getTime() - 5 * DAY));
      // the second phone, in another zone, on every step
      await phone.setTimeZone(coach, 'Pacific/Honolulu', 'device');
      await phone.setTimeZone(coach, 'Europe/Paris', 'device');
      const from = new Date(new Date(`${day}T00:00:00.000Z`).getTime() - DAY).toISOString();
      const to = new Date(new Date(`${day}T00:00:00.000Z`).getTime() + 2 * DAY).toISOString();
      const res = await server.call('GET', `coaches/${coach}/open-slots?${new URLSearchParams({ from, to })}`, client);
      const that = res.body.slots.filter((s: { start_at: string }) => clock(s.start_at, zone).startsWith(day));
      expect(clock(that[0].start_at, zone)).toBe(`${day} 09:00`);
      expect(clock(that[that.length - 1].end_at, zone)).toBe(`${day} 17:00`);
      say(`${zone} ${day}: first ${that[0].start_at}, a client in Sydney reads ${clock(that[0].start_at, SYDNEY)}`);
      expect(await clocks(coach, client, day)).toEqual([zone]);
    }
    expect(await home(coach)).toBe(zone);
  });

  it('LO2 Kim: notices, a day off, a row over the change, the move to Denver, a press read before the move', async () => {
    jest.setSystemTime(new Date('2027-02-22T15:00:00.000Z'));
    const [kim, ana, bo, cal] = [
      await signUp('Kim', 'coach'), await signUp('Ana', 'client'), await signUp('Bo', 'client'), await signUp('Cal', 'client'),
    ];
    await phone.setTimeZone(kim, NEW_YORK, 'device');
    await phone.setTimeZone(ana, CHICAGO, 'device');
    await phone.setTimeZone(bo, SYDNEY, 'device');
    for (const c of [ana, bo, cal]) await joins(c, kim);
    await hours(kim);
    const kind = await kindOf(kim);
    // A day off, given as a date: it is Kim's date, in New York.
    const off = await server.call('POST', 'coach/availability-overrides', kim, { date: '2027-03-10', kind: 'holiday' });
    expect(off.status).toBe(201);
    await phone.setTimeZone(kim, HONOLULU, 'device');
    const around = await openTimes(kim, bo, '2027-03-09', 3);
    const byDay = new Set(around.slots.map((s) => clock(s.start_at, NEW_YORK).slice(0, 10)));
    expect([...byDay]).toEqual(['2027-03-09', '2027-03-11']);
    // Three clients book 9, 10 and 11 of March 9 (New York).
    const told = server.inbox.length;
    const ids: string[] = [];
    for (const [who, hour] of [[ana, 14], [bo, 15], [cal, 16]] as const) {
      const start_at = `2027-03-09T${hour}:00:00.000Z`;
      const end_at = `2027-03-09T${hour + 1}:00:00.000Z`;
      const r = await server.post('sessions', { coach_id: kim, session_type_id: kind, title: 'Strength', start_at, end_at }, who);
      expect(r.status).toBe(201);
      ids.push(r.body.id);
    }
    const name = new Map([[kim, 'Kim'], [ana, 'Ana'], [bo, 'Bo'], [cal, 'Cal']]);
    for (const n of server.inbox.slice(told)) say(`notice to ${name.get((n as any).userId ?? (n as any).user_id)}: ${(n as any).title} / ${(n as any).body}`);
    // Bo moves to the afternoon of March 11.
    const at = server.inbox.length;
    const moved = await server.post(`sessions/${ids[1]}/reschedule`, { start_at: '2027-03-11T20:00:00.000Z', end_at: '2027-03-11T21:00:00.000Z' }, bo);
    expect(moved.status).toBe(200);
    for (const n of server.inbox.slice(at)) say(`moved, notice to ${name.get((n as any).userId ?? (n as any).user_id)}: ${(n as any).body}`);
    // Just outside: 5 PM in New York.
    const late = await server.post('sessions', { coach_id: kim, session_type_id: kind, title: 'Strength', start_at: '2027-03-11T22:00:00.000Z', end_at: '2027-03-11T23:00:00.000Z' }, ana);
    expect([late.status, late.body.code]).toEqual([409, 'SLOT_UNAVAILABLE']);
    // A row of six weeks from March 2, 9 AM in New York: over March 14 it stays 9 AM.
    const ask = { client_id: ana, session_type_id: kind, start_at: '2027-03-02T14:00:00.000Z', count: '6' };
    const look = await server.look(ask, kim);
    expect(look.status).toBe(200);
    const starts = look.body.dates.filter((d) => !d.skipped).map((d) => d.start_at);
    say(`row: ${look.body.dates.map((d) => `${clock(d.start_at, NEW_YORK)} ${d.state}`).join(' | ')}`);
    expect(new Set(look.body.dates.map((d) => clock(d.start_at, NEW_YORK).slice(11)))).toEqual(new Set(['09:00']));
    const press = await server.book({ id: randomUUID(), client_id: ana, session_type_id: kind, starts }, kim);
    expect([press.status, press.body.count]).toEqual([201, 6]);
    // The next row is read, then Kim says Phoenix (no change of clocks there), then the old press comes.
    const second = { client_id: bo, session_type_id: kind, start_at: '2027-03-05T15:00:00.000Z', count: '4' };
    const read = await server.look(second, kim);
    const stale = read.body.dates.filter((d) => !d.skipped).map((d) => d.start_at);
    const all = () => prisma.coachingSession.findMany({ where: { coach_id: kim }, orderBy: { id: 'asc' } });
    const before = await all();
    const change = await options(kim, { time_zone: 'America/Phoenix' });
    expect([change.status, change.body.time_zone]).toEqual([200, 'America/Phoenix']);
    expect(await all()).toEqual(before);
    const old = await server.book({ id: randomUUID(), client_id: bo, session_type_id: kind, starts: stale }, kim);
    say(`a row read before the zone changed: ${old.status} ${old.body.code} ${old.body.message}`);
    expect(old.status).toBeGreaterThanOrEqual(400);
    expect(await all()).toEqual(before);
    expect(await clocks(kim, ana, '2027-03-12')).toEqual(['America/Phoenix']);
    // An old session outside the new hours can still be read, and moved into the new hours.
    const mv = await server.post(`sessions/${ids[0]}/reschedule`, { start_at: '2027-03-12T16:00:00.000Z', end_at: '2027-03-12T17:00:00.000Z' }, ana);
    say(`Ana moves an old session to 9 AM in Phoenix: ${mv.status}`);
    expect(mv.status).toBe(200);
    // Cal has no zone: the notice is on the coach's clock.
    expect(await resolveRecipientTimeZone(prisma, cal)).toBe('America/Phoenix');
    expect(await resolveRecipientTimeZone(prisma, kim)).toBe(HONOLULU);
  });

  it('LO3 offered times outside the new hours: they stand, and read as gone', async () => {
    jest.setSystemTime(new Date('2027-05-03T15:00:00.000Z'));
    const [kim, ana] = [await signUp('Kim', 'coach'), await signUp('Ana', 'client')];
    await phone.setTimeZone(kim, NEW_YORK, 'device');
    await joins(ana, kim);
    await hours(kim);
    const kind = await kindOf(kim);
    const offers = new TimeOffersService(prisma);
    const chat = { coachId: kim, clientId: ana };
    const { card, body } = await offers.prepare({ id: kim, role: 'coach' }, chat, {
      session_type_id: kind, starts: ['2027-05-05T13:00:00.000Z', '2027-05-05T18:00:00.000Z'],
    });
    say(`offer: ${body.replace(/\n/g, ' / ')}`);
    const view = async () => (await offers.views(chat, [{ id: 'm', card: card as never }])).get('m')?.times.map((t) => `${t.start_at} ${t.state}`);
    say(`offer in New York: ${(await view())?.join(', ')}`);
    await options(kim, { time_zone: DENVER });
    say(`offer after Denver: ${(await view())?.join(', ')}`);
    expect((await view())?.map((t) => t.split(' ')[0])).toEqual(['2027-05-05T13:00:00.000Z', '2027-05-05T18:00:00.000Z']);
  });

  it('LO4 a head coach and a sub-coach each on their own clock; a team made first', async () => {
    jest.setSystemTime(new Date('2027-05-03T15:00:00.000Z'));
    const [head, sub, client] = [await signUp('Hal', 'coach'), await signUp('Sue', 'coach'), await signUp('Cy', 'client')];
    const team = new TeamService(prisma, fakeOf<never>({}), audit);
    try { await team.upsertProfile(head, { business_name: 'North' }); } catch (e) { say(`team: ${(e as Error).message}`); }
    await phone.setTimeZone(head, 'America/Halifax', 'device');
    await phone.setTimeZone(sub, 'America/Boise', 'device');
    await joins(client, head);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: sub } as never });
    await prisma.subCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: sub, client_id: client, assigned_by_id: head } as never });
    for (const c of [head, sub]) await hours(c);
    const mine = await server.call('GET', 'my-coaches', client);
    say(`my coaches: ${JSON.stringify(mine.body.map((c: any) => [c.relationship, c.timezone]))}`);
    expect(mine.body.map((c: any) => c.timezone)).toEqual(['America/Halifax', 'America/Boise']);
    for (const [c, z] of [[head, 'America/Halifax'], [sub, 'America/Boise']] as const) {
      const { slots, timezone } = await openTimes(c, client, '2027-05-06');
      expect([timezone, clock(slots[0].start_at, z)]).toEqual([z, '2027-05-06 09:00']);
    }
    // A coach made by the web admin, no phone yet: Los Angeles, then the first phone.
    const [boss, neu] = [await signUp('Olly', 'client'), await signUp('Neu', 'client')];
    await admin.promoteUser(boss, neu, 'coach');
    expect((await options(neu)).body.time_zone).toBe(LOS_ANGELES);
    await phone.setTimeZone(neu, 'America/Detroit', 'device');
    expect([(await options(neu)).body.time_zone, await home(neu)]).toEqual(['America/Detroit', 'America/Detroit']);
    // Coach, then client again, then coach again: the zone of the calendar stood.
    await admin.promoteUser(boss, neu, 'student');
    await phone.setTimeZone(neu, 'Europe/Rome', 'device');
    await admin.promoteUser(boss, neu, 'coach');
    expect((await options(neu)).body.time_zone).toBe('America/Detroit');
  });

  it('LO5 first saves that meet: settings and phone, and the options beside the phone', async () => {
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await signUp('Lee', 'coach'), await signUp('Lou', 'coach')];
      await Promise.all([phone.updatePreferences(a, { timezone: NEW_YORK }), phone.setTimeZone(a, DENVER), phone.updatePreferences(a, { message_push: false })]);
      const kept = await home(a);
      expect([NEW_YORK, DENVER]).toContain(kept);
      const [, saved, other] = await Promise.all([phone.setTimeZone(b, HONOLULU), options(b, { time_zone: DENVER }), options(b, { buffer_after_minutes: 10 })]);
      expect([saved.status, other.status, await home(b)]).toEqual([200, 200, DENVER]);
    }
  });

  it('LO6 what time_zone takes', async () => {
    const coach = await signUp('Lee', 'coach');
    await phone.setTimeZone(coach, NEW_YORK);
    for (const time_zone of ['EST', '-05:00', 'Etc/GMT+5', 'america/denver', '  America/Boise ', 'US/Eastern', 'GMT', 'Etc/UTC', 'Eastern', ['America/Denver'], { a: 1 }, true]) {
      const r = await options(coach, { time_zone });
      say(`time_zone ${JSON.stringify(time_zone)}: ${r.status} ${r.body.time_zone ?? r.body.message}`);
      expect([200, 400]).toContain(r.status);
      if (r.status === 400) expect(r.body.message).toBe(REFUSAL);
    }
    const client = await signUp('Cy', 'client');
    expect((await options(client, { time_zone: DENVER })).status).toBe(403);
  });
});
