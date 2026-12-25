// @ts-nocheck
/** Throwaway cases of seat LS, round 2: the press beside what came to main with the train. Never merge. */
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AccountDeletionStorageService } from '../../src/account-deletion/account-deletion.storage';
import { mintImageKey, sentImageKey } from '../../src/community/images/community-image-store';
import { ERROR_DETAIL_ALLOWLIST } from '../../src/filters/error-details';
import { PHOTO_CARD_TYPE } from '../../src/messaging/chat-photos';
import { PrismaService } from '../../src/prisma.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const WEEK = 7 * 24 * 60;
jest.setTimeout(240_000);
const say = (line: string) => process.stdout.write(`\n● LS ${line}\n`);

(DB_URL ? describe : describe.skip)('LS join', () => {
  const url = { datasources: { db: { url: DB_URL } } };
  const prisma = new PrismaService(url);
  const prisma2 = new PrismaService(url);
  const [sam, ana, strength] = [randomUUID(), randomUUID(), randomUUID()];
  const audits: any[] = [];
  const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3.7 * 86_400_000);
  const at = (week: number, minutes = 0) => plus(first, week * WEEK + minutes);
  const weeks = (n: number) => Array.from({ length: n }, (_, w) => iso(at(w)));
  let server: any;
  const user = (id: string, name: string, coach_id: string | null) =>
    prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id },
    });
  const press = (id: string, client_id: string, starts: string[]) =>
    server.book({ id, client_id, session_type_id: strength, starts }, sam);
  const rows = () => prisma.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
  const settled = async () => {
    for (let i = 0; i < 400; i++) {
      if ((await prisma.coachingSession.count({ where: { status: 'scheduled', calendar_event_id: null } })) === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const nothing = { list: async () => ({ data: [], error: null }), remove: async () => ({ data: [], error: null }) };
  const stored: any = {
    getClient: () => ({
      auth: { admin: { deleteUser: async () => ({ error: null }) } },
      storage: { from: () => nothing, getBucket: async (id: string) => ({ data: { id, name: id }, error: null }) },
    }),
  };
  const config: any = { get: () => undefined };
  const deletion = new AccountDeletionService(
    prisma2 as any,
    { write: async () => undefined } as any,
    config,
    stored,
    {} as any,
    new AccountDeletionStorageService(config, stored, {} as any),
    {
      collectSubscriptionIds: async () => [],
      collectUnboundAttemptSubscriptionIds: async () => [],
      cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
    } as any,
    { collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) } as any,
  );
  beforeAll(async () => {
    await user(sam, 'Sam', null);
    await user(ana, 'Ana', sam);
    await prisma.coachProfile.create({
      data: { user_id: sam, timezone: 'America/Phoenix', invite_code: sam.slice(0, 8), booking_window_days: 365 },
    });
    await prisma.sessionType.create({
      data: { id: strength, coach_id: sam, name: 'Strength', duration_minutes: 60, auto_approve: true },
    });
    server = await openScheduling(prisma, (id: string) => prisma.user.findUnique({ where: { id } }), audits);
  });
  afterEach(async () => {
    await settled();
    await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    for (const list of [audits, server.inbox, server.pushes]) list.length = 0;
  });
  afterAll(async () => {
    await server?.close();
    await prisma.$disconnect();
    await prisma2.$disconnect();
  });

  it('the real deletion of a client with a row of 52 and photos of the coach in the chat', async () => {
    const jordan = randomUUID();
    await user(jordan, 'Jordan', sam);
    const id = randomUUID();
    expect((await press(id, jordan, weeks(52))).status).toBe(201);
    await settled();
    const key = sentImageKey(mintImageKey(sam));
    const photos = [{ key, width: 800, height: 600, size_bytes: 5 }];
    await prisma.coachMessage.create({
      data: {
        coach_id: sam,
        client_id: jordan,
        sender_id: sam,
        body: 'Photo',
        card: { create: { card_type: PHOTO_CARD_TYPE, snapshot: { photos, words: false } } },
      },
    });
    const t0 = Date.now();
    const done = await deletion.finalizeUserDeletion(jordan, { mode: 'admin' });
    const after = await rows();
    say(`deletion: ${JSON.stringify(done)} in ${Date.now() - t0} ms, ${after.length} rows, ${[...new Set(after.map((r) => `${r.status} ${r.title} client=${r.client_id} link=${r.video_url}`))]}`);
    expect(done.outcome).toBe('finalized');
    expect(after).toHaveLength(52);
    expect(after.every((r) => r.client_id === null && r.title === 'Session' && r.series_id === id)).toBe(true);
    const erased = await prisma.communityVoiceErasure.findMany({ where: { target: key } });
    expect(erased).toHaveLength(1);
    const told = server.inbox.length;
    const again = await press(id, jordan, weeks(52));
    const fresh = await press(randomUUID(), jordan, [iso(at(0, 180))]);
    say(`the same press after it: ${again.status} ${again.body.code}; a new one: ${fresh.status} ${fresh.body.code}`);
    expect(again.status).toBe(400);
    expect(fresh.status).toBe(403);
    expect(server.inbox).toHaveLength(told);
    const look = await server.look({ client_id: ana, session_type_id: strength, start_at: iso(at(0)), count: '3' }, sam);
    expect(look.body.dates[0]).toMatchObject({ state: 'taken', skipped: true, taken_by: { client_name: null } });
    const cut = await server.post(`sessions/${id}/cancel`, { following: true }, sam);
    expect([cut.status, ...new Set((await rows()).map((r) => r.status))]).toEqual([200, 'canceled']);
  });

  it('a press in the second in which the account of the client is deleted', async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < 16; round++) {
      const jordan = randomUUID();
      await user(jordan, 'Jordan', sam);
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const [p, d] = await Promise.all([
        wait((round % 4) * 12).then(() => press(randomUUID(), jordan, weeks(6))),
        wait(((15 - round) % 4) * 6).then(() => deletion.finalizeUserDeletion(jordan, { mode: 'admin' })),
      ]);
      await settled();
      const all = await rows();
      const key = `press ${p.status} ${p.body.code ?? ''} deletion ${d.outcome} rows=${all.length} named=${all.filter((r) => r.client_id).length}`;
      seen[key] = (seen[key] ?? 0) + 1;
      expect(d.outcome).toBe('finalized');
      expect([0, 6]).toContain(all.length);
      expect(p.status).toBe(all.length === 6 ? 201 : 403);
      await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
    }
    say(`press beside deletion: ${JSON.stringify(seen)}`);
  });

  it('both lists of what a refusal may say stand side by side', () => {
    const list: any = ERROR_DETAIL_ALLOWLIST;
    expect(Object.keys(list.SLOT_TAKEN).sort()).toEqual(['start_at', 'starts']);
    expect(list.SLOT_TAKEN.starts(weeks(52))).toBe(true);
    expect(list.SLOT_TAKEN.starts([...weeks(52), iso(at(52))])).toBe(false);
    expect(list.SLOT_TAKEN.starts(['Ana'])).toBe(false);
    expect(list.CHECK_IN_ANSWER_INVALID.question('q1')).toBe(true);
  });
});
