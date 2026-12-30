/**
 * PRIVACY-COACH-BE, DECISION 7951494029 point 1: a client's score never grades the coach, over a real database.
 *
 * The health page says that we use a client's score to coach that client. The real CoachEffectivenessService and
 * SubCoachScopeService run on a replayed Postgres; every query is logged. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CoachEffectivenessService } from '../../src/coach/coach-effectiveness.service';
import type { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-score-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T05:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

(DB_URL ? describe : describe.skip)('the coach score and the client score', () => {
  const db = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const queries: string[] = [];
  db.$on('query', (e) => queries.push(e.query));
  const prisma = cast<PrismaService>(db);
  const service = new CoachEffectivenessService(prisma, new SubCoachScopeService(prisma));
  const coach = randomUUID();
  const clients = Array.from({ length: 4 }, () => randomUUID());

  const person = (id: string, role: 'coach' | 'student', created_at: Date, extra = {}) =>
    db.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.com`,
        name: 'Made Up',
        role,
        created_at,
        ...extra,
      },
    });

  /** The coach's new row after every client's own score went from `first` to `last` (null: no score at all). */
  const scoreWhen = async (scores: [first: number, last: number] | null) => {
    await db.ptmPrediction.deleteMany({ where: { user_id: { in: clients } } });
    if (scores)
      await db.ptmPrediction.createMany({
        data: clients.flatMap((user_id) =>
          scores.map((risk_score, i) => ({
            user_id,
            risk_score,
            success_score: 1 - risk_score,
            prediction_basis: 'heuristic_v1' as const,
            computed_at: ago(i === 0 ? 74 : 20),
          })),
        ),
      });
    queries.length = 0;
    return service.score(coach, NOW);
  };

  beforeAll(async () => {
    await person(coach, 'coach', ago(300));
    for (const [i, id] of clients.entries())
      await person(id, 'student', ago(75), {
        coach_id: coach,
        // One of the four left after 20 days.
        archived_at: i === 3 ? ago(55) : null,
      });
    // Two of the four finished their first 90 days.
    for (const user_id of clients.slice(0, 2))
      await db.clientOutcome.create({
        data: { user_id, outcome_type: 'completed_90day', labelled_at: ago(3) },
      });
    // Ten messages each in four weeks: 2.5 a week, half of the cap.
    await db.coachMessage.createMany({
      data: clients.flatMap((client_id) =>
        Array.from({ length: 10 }, (_, i) => ({
          coach_id: coach,
          client_id,
          sender_id: coach,
          body: 'made up',
          created_at: ago(i + 1),
        })),
      ),
    });
  });

  afterAll(async () => {
    await db.coachMessage.deleteMany({ where: { coach_id: coach } });
    await db.user.deleteMany({ where: { id: { in: clients } } });
    await db.user.deleteMany({ where: { id: coach } });
    await db.$disconnect();
  });

  it("is the same whether the clients' own scores rise, fall or are missing", async () => {
    const rise = await scoreWhen([0.1, 0.9]);
    const fall = await scoreWhen([0.9, 0.1]);
    const none = await scoreWhen(null);
    expect(fall.score).toBe(rise.score);
    expect(none.score).toBe(rise.score);
    expect(fall.factors).toEqual(rise.factors);
    expect(none.factors).toEqual(rise.factors);
  });

  it('never reads the table of client scores', async () => {
    await scoreWhen([0.9, 0.1]);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((q) => /PtmPrediction/i.test(q))).toEqual([]);
  });

  it('counts finishing 40, staying 33 and messages 27, and marks the new row v2', async () => {
    const row = await scoreWhen(null);
    // Half finished (20), three of four stayed (24.75), half of the message cap (13.5).
    expect(row.score).toBeCloseTo(58.3, 1);
    expect(row.bucket).toBe('consistent');
    expect(row.basis).toBe('v2');
  });

  it('leaves a stored row as it is', async () => {
    const old = await db.coachEffectivenessScore.create({
      data: {
        coach_id: coach,
        score: 47.5,
        bucket: 'developing',
        basis: 'v1',
        factors: { components: [{ key: 'risk_delta', contribution: 0.225 }] },
        computed_at: ago(1),
      },
    });
    await scoreWhen([0.9, 0.1]);
    expect(await db.coachEffectivenessScore.findUnique({ where: { id: old.id } })).toEqual(old);
  });
});
