import { randomUUID } from 'crypto';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(240_000);
const ROUNDS = 24;
const HOUR = 3_600_000;

(DB_URL ? describe : describe.skip)('LO attack, live, two connections', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const [one, two] = [0, 1].map(() => new PrismaService({ datasources: { db: { url } } }));
  const [sam, jordan, kit, kind] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let audits: string[] = [];
  let told: Array<[string, string]> = [];
  const serviceOn = (db: PrismaService) =>
    new SchedulingService(
      db,
      stub<AuditService>({
        write: async (a: AuditWriteInput) => audits.push(`${a.action} ${a.targetId}`),
      }),
      new SchedulingProviderRegistry(
        new StubCalendarAdapter(),
        new GoogleCalendarAdapter(),
        new StubVideoAdapter(),
        new GoogleMeetAdapter(),
        new ZoomVideoAdapter(),
      ),
      new BookingEmitter(
        stub<NotificationsService>({
          createNotification: async (n: { body: string; user_id: string }) => ({
            id: `${told.push([n.user_id, n.body])}`,
          }),
          getPreferences: async (user_id: string) => ({ user_id, booking_push: true }),
          sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
        }),
        db,
      ),
    );
  const [a, b] = [serviceOn(one), serviceOn(two)];
  const coach = { id: sam, role: 'coach', email: null, coach_id: null } as const;
  const client = { id: jordan, role: 'student', email: null, coach_id: sam } as const;
  const other = { id: kit, role: 'student', email: null, coach_id: sam } as const;
  /** 10:00 UTC, n weeks ahead. */
  const week = (n: number, hours = 0) => {
    const d = new Date(Date.now() + n * 168 * HOUR);
    d.setUTCHours(10, 0, 0, 0);
    return new Date(d.getTime() + hours * HOUR);
  };
  const row = async (n: number) => {
    const ids = Array.from({ length: n }, () => randomUUID());
    await one.coachingSession.createMany({
      data: ids.map((id, i) => ({
        id,
        series_id: ids[0],
        coach_id: sam,
        client_id: jordan,
        session_type_id: kind,
        status: 'scheduled' as const,
        title: 'Strength',
        start_at: week(i + 1),
        end_at: week(i + 1, 1),
      })),
    });
    return ids;
  };
  const all = () =>
    one.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
  const settle = async (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'ok',
      (e: { response?: { code?: string; statusCode?: number }; message?: string }) =>
        e.response?.code ?? `RAW ${e.message?.slice(0, 200)}`,
    );
  const jitter = (r: number, side: 0 | 1) =>
    new Promise((res) => setTimeout(res, side === r % 2 ? Math.floor(r / 2) % 12 : 0));
  const following = { following: true } as const;
  const both = async (r: number, x: () => Promise<unknown>, y: () => Promise<unknown>) => {
    audits = [];
    told = [];
    return Promise.all([jitter(r, 0).then(() => settle(x())), jitter(r, 1).then(() => settle(y()))]);
  };
  const cancelAudits = () => audits.filter((x) => x.startsWith('session.canceled'));
  const once = (list: string[]) => expect(new Set(list).size).toBe(list.length);

  beforeAll(async () => {
    const user = (id: string, name: string, coach_id: string | null) =>
      one.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name,
          role: coach_id ? 'student' : 'coach',
          coach_id,
        },
      });
    await user(sam, 'Sam', null);
    await user(jordan, 'Jordan', sam);
    await user(kit, 'Kit', sam);
    await one.sessionType.create({
      data: { id: kind, coach_id: sam, name: 'Strength', duration_minutes: 60, auto_approve: true },
    });
    await one.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
        coach_id: sam,
        day_of_week,
        start_minute: 0,
        end_minute: 24 * 60,
      })),
    });
  });
  afterEach(() => one.coachingSession.deleteMany({ where: { coach_id: sam } }));
  afterAll(async () => {
    await one.$disconnect();
    await two.$disconnect();
  });
  const seen: Record<string, number> = {};
  const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
  afterAll(() => console.log('LO-SEEN', JSON.stringify(seen)));

  /** Nothing of the row that starts at or after the pressed one may stand. */
  const nothingLater = async (pressed: string) => {
    const rows = await all();
    const from = rows.find((s) => s.id === pressed)?.start_at.getTime() ?? 0;
    expect(
      rows.filter((s) => s.series_id && s.status !== 'canceled' && s.start_at.getTime() >= from),
    ).toEqual([]);
    return rows;
  };

  it('A the client moves a later one before the pressed one, at the same moment', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(8);
      const to = week(2, 5);
      const res = await both(
        r,
        () => a.cancelSession(coach, ids[3], following),
        () =>
          b.rescheduleSession(client, ids[6], {
            start_at: to.toISOString(),
            end_at: new Date(to.getTime() + HOUR).toISOString(),
          }),
      );
      count(`A ${res.join('/')}`);
      expect(res[0]).toBe('ok');
      const rows = await nothingLater(ids[3]);
      const moved = rows.find((s) => s.id === ids[6]);
      expect(moved?.status).toBe(res[1] === 'ok' ? 'scheduled' : 'canceled');
      expect(rows.filter((s) => s.status === 'scheduled')).toHaveLength(res[1] === 'ok' ? 4 : 3);
      expect(told.filter(([who]) => who === jordan)).toHaveLength(1);
      once(cancelAudits());
      expect(cancelAudits()).toHaveLength(res[1] === 'ok' ? 4 : 5);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });

  it('B the client moves an earlier one behind the pressed one, at the same moment', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(8);
      const to = week(6, 5);
      const res = await both(
        r,
        () => a.cancelSession(coach, ids[3], following),
        () =>
          b.rescheduleSession(client, ids[1], {
            start_at: to.toISOString(),
            end_at: new Date(to.getTime() + HOUR).toISOString(),
          }),
      );
      count(`B ${res.join('/')}`);
      expect(res).toEqual(['ok', 'ok']);
      const moved = (await all()).find((s) => s.id === ids[1]);
      // It went behind before the cancel (gone too) or after it (the client chose the time after).
      count(`B moved one ${moved?.status}`);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });

  it('C two cancels at the same moment, of the same one and of two', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(8);
      const same = r % 4 < 2;
      const res = await both(
        r,
        () => a.cancelSession(coach, ids[2], following),
        () => b.cancelSession(coach, ids[same ? 2 : 5], following),
      );
      count(`C ${same ? 'same' : 'two'} ${res.join('/')}`);
      expect(res.filter((x) => x === 'ok').length).toBeGreaterThanOrEqual(1);
      await nothingLater(ids[2]);
      once(cancelAudits());
      expect(cancelAudits()).toHaveLength(6);
      expect(told).toHaveLength(res.filter((x) => x === 'ok').length);
      if (same) expect([...res].sort()).toEqual(['SESSION_STATE_CHANGED', 'ok']);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });

  it('D somebody books a time that comes free, at the same moment', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(8);
      const res = await both(
        r,
        () => a.cancelSession(coach, ids[2], following),
        () =>
          b.requestSession(other, {
            coach_id: sam,
            session_type_id: kind,
            title: 'Strength',
            start_at: week(5).toISOString(),
            end_at: week(5, 1).toISOString(),
          }),
      );
      count(`D ${res.join('/')}`);
      expect(res[0]).toBe('ok');
      expect(['ok', 'SLOT_TAKEN']).toContain(res[1]);
      const rows = await nothingLater(ids[2]);
      const kits = rows.filter((s) => s.client_id === kit);
      expect(kits.map((s) => s.status)).toEqual(res[1] === 'ok' ? ['scheduled'] : []);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });

  it('E the client cancels the pressed one or a later one, at the same moment', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(8);
      const which = r % 4 < 2 ? 2 : 5;
      const res = await both(
        r,
        () => a.cancelSession(coach, ids[2], following),
        () => b.cancelSession(client, ids[which], {}),
      );
      count(`E ${which} ${res.join('/')}`);
      once(cancelAudits());
      const rows = await all();
      const gone = rows.filter((s) => s.status === 'canceled').length;
      if (res[0] === 'ok') {
        await nothingLater(ids[2]);
        expect(gone).toBe(6);
      } else {
        // The client's own cancel of the pressed one came first: all or none.
        expect([which, res, gone]).toEqual([2, ['SESSION_STATE_CHANGED', 'ok'], 1]);
      }
      expect(cancelAudits()).toHaveLength(gone);
      expect(told).toHaveLength(res.filter((x) => x === 'ok').length);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });

  it('F a move that says what the coach saw against the client own move, at the same moment', async () => {
    for (let r = 0; r < ROUNDS; r++) {
      const ids = await row(3);
      const [mine, theirs] = [week(1, 3), week(1, 7)];
      const go = (d: Date) => ({
        start_at: d.toISOString(),
        end_at: new Date(d.getTime() + HOUR).toISOString(),
        expected_start_at: week(1).toISOString(),
      });
      const res = await both(
        r,
        () => a.rescheduleSession(coach, ids[0], go(mine)),
        () => b.rescheduleSession(client, ids[0], go(theirs)),
      );
      count(`F ${res.join('/')}`);
      expect([...res].sort()).toEqual(['SESSION_MOVED', 'ok']);
      const now = (await all()).find((s) => s.id === ids[0]);
      expect(now?.start_at).toEqual(res[0] === 'ok' ? mine : theirs);
      expect(now?.series_id).toBe(ids[0]);
      expect(told).toHaveLength(1);
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
  });
});
