import { randomUUID } from 'crypto';
import type { AuditService } from '../../src/audit/audit.service';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { FastingService } from '../../src/fasting/fasting.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();

(DB_URL ? describe : describe.skip)('review probe: fasts beside the meals', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: jest.fn(async () => undefined) } as unknown as AuditService;
  const scope = new SubCoachScopeService(prisma);
  const coach = new CoachService(prisma, audit, new ConsentService(prisma, audit, scope), scope);
  const timer = new FastingService(prisma, { invalidateForUser: jest.fn() } as unknown as ClientAIContextService);
  const [F, T, U, A, B] = Array.from({ length: 5 }, () => randomUUID());
  const REFUSED = { error: 'Client not found' };
  const H = 3_600_000;
  const now = Date.now();
  const read = async (who: string, days = 90, opts = {}) =>
    (await coach.getClientTimeline(who, A, days, 'coach', opts)) as Record<string, any>;

  beforeAll(async () => {
    const people: [string, string, string | null][] = [
      [F, 'coach', null],
      [U, 'coach', null],
      [T, 'coach', F],
      [A, 'student', F],
      [B, 'student', U],
    ];
    for (const [id, role, coach_id] of people) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: role as never, coach_id },
      });
    }
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: F, sub_coach_id: T } });
  });
  afterAll(() => prisma.$disconnect());

  it('two in a day and one running', async () => {
    const mk = (user_id: string, s: number, e: number | null) =>
      prisma.fastingWindow.create({
        data: { user_id, start_time: new Date(now - s * H), end_time: e === null ? null : new Date(now - e * H) },
      });
    const old = await mk(A, 90 * 24 + 60, 90 * 24 + 50);
    const one = await mk(A, 60, 50);
    const two = await mk(A, 49, 48);
    const runs = await mk(A, 3, null);
    const stranger = await mk(B, 30, 20);
    await expect(timer.startFast(A, {})).rejects.toThrow('already in progress');
    const all = await read(F);
    expect(all.fasts.map((f: { id: string }) => f.id)).toEqual([runs.id, two.id, one.id]);
    expect(Object.keys(all.fasts[0]).sort()).toEqual(['day', 'end_time', 'id', 'start_time']);
    expect(all.client_time_zone).toBe('America/Los_Angeles');
    expect(JSON.stringify(all)).not.toContain(old.id);
    // A page asked from another client's row holds the client's own rows only.
    const ids = (await read(F, 90, { fastsCursor: stranger.id })).fasts.map((f: { id: string }) => f.id);
    expect(ids).not.toContain(stranger.id);
    // A page asked from a removed row ends; the rest of the answer stands.
    await timer.deleteFast(A, two.id);
    expect((await read(F, 90, { fastsCursor: two.id })).fasts).toEqual([]);
    expect((await read(F)).fasts.map((f: { id: string }) => f.id)).toEqual([runs.id, one.id]);
    expect((await read(F, 1)).fasts.map((f: { id: string }) => f.id)).toEqual([runs.id]);
  });

  it('team coach: only while the client is theirs', async () => {
    expect(await read(T)).toEqual(REFUSED);
    const seat = await prisma.subCoachAssignment.create({ data: { head_coach_id: F, sub_coach_id: T, client_id: A } });
    expect((await read(T)).fasts).toHaveLength(2);
    await prisma.subCoachAssignment.update({ where: { id: seat.id }, data: { unassigned_at: new Date() } });
    expect(await read(T)).toEqual(REFUSED);
  });

  it('archived: as the meals; no coach: nobody; account removed: no fast, no zone', async () => {
    await prisma.user.update({ where: { id: A }, data: { archived_at: new Date() } });
    const kept = await read(F);
    expect([kept.consent.food_macros, kept.fasts.length]).toEqual([true, 2]);
    await prisma.user.update({ where: { id: A }, data: { archived_at: null, deleted_at: new Date() } });
    const gone = await read(F);
    expect(gone).toMatchObject({ meals: [], fasts: [], consent: { food_macros: false } });
    expect(JSON.stringify(gone)).not.toContain('client_time_zone');
    await prisma.user.update({ where: { id: A }, data: { deleted_at: null, coach_id: null } });
    for (const who of [F, T, U]) expect(await read(who)).toEqual(REFUSED);
  });
});
