/** Throwaway: a row that a coach booked, and what main took in since: the erasing of an account with chat photos. */
jest.mock('jose', () => ({ createRemoteJWKSet: jest.fn(), jwtVerify: jest.fn(), errors: {} }));
import { randomUUID } from 'crypto';
import type { AuditWriteInput } from '../../src/audit/audit.service';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import { mintImageKey, sentImageKey } from '../../src/community/images/community-image-store';
import { PrismaService } from '../../src/prisma.service';
import { cast } from '../engagement/_fake-db';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Deps = ConstructorParameters<typeof AccountDeletionService>;
const WEEK = 7 * 24 * 60;
const nothing = {
  list: async () => ({ data: [], error: null }),
  remove: async () => ({ data: [], error: null }),
  info: async () => ({
    data: null,
    error: Object.assign(new Error('Object not found'), {
      name: 'StorageApiError',
      status: 400,
      statusCode: '404',
    }),
  }),
};
const stored = cast<Deps[3]>({
  getClient: () => ({
    auth: { admin: { deleteUser: async () => ({ error: null }) } },
    storage: {
      from: () => nothing,
      getBucket: async (id: string) => ({ data: { id, name: id }, error: null }),
    },
  }),
});

(DB_URL ? describe : describe.skip)('LO 1398 round 2, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audits: AuditWriteInput[] = [];
  const [sam, jordan, ana, strength] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 2.5 * 86_400_000);
  const at = (week: number) => plus(first, week * WEEK);
  const starts = (n: number, from = 0) => Array.from({ length: n }, (_, w) => iso(at(from + w)));
  let server: Awaited<ReturnType<typeof openScheduling>>;
  const book = (id: string, client_id: string, list: string[]) =>
    server.book({ id, client_id, session_type_id: strength, starts: list }, sam);
  const look = (client_id: string, count: string) =>
    server.look({ client_id, session_type_id: strength, start_at: iso(first), count }, sam);
  const settled = async () => {
    for (let i = 0; i < 400; i++) {
      const open = { coach_id: sam, status: 'scheduled' as const, calendar_event_id: null };
      if ((await prisma.coachingSession.count({ where: open })) === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the work after the press did not end');
  };
  const erase = async (userId: string) => {
    const config = cast<Deps[2]>({ get: () => undefined });
    const deletion = new AccountDeletionService(
      cast<Deps[0]>(prisma),
      cast<Deps[1]>({ write: async () => undefined }),
      config,
      stored,
      cast<Deps[4]>({}),
      new AccountDeletionStorageService(config, stored, cast({})),
      cast<Deps[6]>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
      }),
      cast<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    return (await deletion.finalizeUserDeletion(userId, { mode: 'admin' })).outcome;
  };
  const photo = (sender_id: string) =>
    prisma.coachMessage.create({
      data: {
        coach_id: sam,
        client_id: jordan,
        sender_id,
        body: 'Like this',
        card: {
          create: {
            card_type: 'photo',
            snapshot: {
              photos: [
                {
                  key: sentImageKey(mintImageKey(sender_id, randomUUID(), Date.now(), 'chat1')),
                  width: 8,
                  height: 6,
                  size_bytes: 9,
                },
              ],
              words: true,
            },
          },
        },
      },
    });

  beforeAll(async () => {
    process.env.VOICE_KEY_SIGNING_SECRET = 'made-up-secret-for-this-throwaway';
    const user = (id: string, name: string, coach_id: string | null) =>
      prisma.user.create({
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
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({
      data: { user_id: sam, timezone: 'America/Los_Angeles', invite_code: sam.slice(0, 8) },
    });
    await prisma.sessionType.create({
      data: { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60 },
    });
    server = await openScheduling(
      prisma,
      (id) => prisma.user.findUnique({ where: { id } }),
      audits,
    );
  });
  afterAll(async () => {
    delete process.env.VOICE_KEY_SIGNING_SECRET;
    await server?.close();
    await prisma.$disconnect();
  });

  it('a client with a row and photos goes: the row, the look, the same press, the way out, then the coach goes', async () => {
    const row = randomUUID();
    const asked = await look(jordan, '12');
    const dates = asked.body.dates.filter((d) => !d.skipped).map((d) => d.start_at);
    expect(dates).toHaveLength(12);
    const booked = await book(row, jordan, dates);
    expect([booked.status, booked.body.count]).toEqual([201, 12]);
    await settled();
    const [mine, theirs] = [await photo(sam), await photo(jordan)];
    expect(
      await prisma.coachMessageCard.count({ where: { message_id: { in: [mine.id, theirs.id] } } }),
    ).toBe(2);
    expect([server.inbox.length, server.pushes.length]).toEqual([1, 1]);

    expect(await erase(jordan)).toBe('finalized');
    const left = await prisma.coachingSession.findMany({
      where: { series_id: row },
      orderBy: { start_at: 'asc' },
    });
    console.log(
      'AFTER THE CLIENT',
      JSON.stringify(left.map((s) => [s.client_id, s.title, s.status, s.video_url])),
    );
    expect(left.map((s) => [iso(s.start_at), s.client_id, s.title])).toEqual(
      dates.map((d) => [d, null, 'Session']),
    );
    expect(
      await prisma.coachMessageCard.count({ where: { message_id: { in: [mine.id, theirs.id] } } }),
    ).toBe(0);

    // The same press once more, a new one for the one who left, and one for Ana over the same times.
    const again = await book(row, jordan, dates);
    const fresh = await book(randomUUID(), jordan, [iso(at(20))]);
    const over = await book(randomUUID(), ana, dates);
    console.log(
      'PRESSES',
      JSON.stringify([
        again.status,
        again.body.code,
        fresh.status,
        fresh.body.code,
        over.status,
        over.body.code,
      ]),
    );
    expect([again.status, again.body.code]).toEqual([400, 'INVALID_TIME']);
    expect([fresh.status, fresh.body.code]).toEqual([403, 'COACH_NOT_BOOKABLE']);
    expect([over.status, over.body.code, over.body.starts]).toEqual([409, 'SLOT_TAKEN', dates]);
    const seen = await look(ana, '1');
    expect(seen.body.dates[0]).toMatchObject({ state: 'taken', taken_by: { client_name: null } });
    expect(JSON.stringify([again, fresh, over, seen])).not.toContain('Jordan');
    expect([server.inbox.length, server.pushes.length]).toEqual([1, 1]);

    // The way out for the coach: one cancel for all that follow, then the times are free for Ana.
    const cancel = await server.post(`sessions/${row}/cancel`, { following: true }, sam);
    console.log('CANCEL', cancel.status, JSON.stringify(cancel.body).slice(0, 300));
    const open = await prisma.coachingSession.count({
      where: { series_id: row, status: 'scheduled' },
    });
    console.log('STILL SCHEDULED', open);
    if (open === 0) {
      const forAna = await book(randomUUID(), ana, dates);
      expect([forAna.status, forAna.body.count]).toEqual([201, 12]);
      await settled();
    }

    // The coach goes, with rows ahead and the kind deleted under them.
    const year = randomUUID();
    const long = await book(year, ana, starts(30, 13));
    expect([long.status, long.body.count]).toEqual([201, 30]);
    await settled();
    expect(await erase(sam)).toBe('finalized');
    const ahead = await prisma.coachingSession.findMany({ where: { series_id: year } });
    console.log(
      'AFTER THE COACH',
      JSON.stringify([
        ...new Set(
          ahead.map((s) =>
            [s.status, s.session_type_id, s.client_id === ana, s.video_url].join(' '),
          ),
        ),
      ]),
    );
    expect(ahead).toHaveLength(30);
  });
});
