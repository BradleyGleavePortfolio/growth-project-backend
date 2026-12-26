import {
  COACH_EFFECTIVENESS_CONSTANTS,
  CoachEffectivenessService,
  bucketFor,
} from '../src/coach/coach-effectiveness.service';

// Phase 6A — coach effectiveness algorithm correctness.
//
// Three synthetic coaches with distinct roster outcomes:
//   * coach-A: high completion, full retention, healthy engagement
//   * coach-B: middling completion + retention, moderate engagement
//   * coach-C: zero completion, low retention, no engagement → developing
//
// We assert (i) ordering of scores (A > B > C), (ii) that buckets
// snap to the documented thresholds, and (iii) that the factors blob
// records every component. A client's own score is none of them
// (DECISION 7951494029 on PRIVACY-COACH-BE).

const DAY_MS = 24 * 60 * 60 * 1000;

interface Client {
  id: string;
  coach_id: string;
  role: 'student';
  deleted_at: null;
  created_at: Date;
  archived_at: Date | null;
}

interface OutcomeRow {
  user_id: string;
  outcome_type:
    | 'completed_90day'
    | 'churned'
    | 'renewed'
    | 'dropped_off'
    | 'milestone_hit'
    | 'upgraded'
    | 'referred';
  labelled_at: Date;
  coach_id: string;
}

interface MessageRow {
  coach_id: string;
  client_id: string;
  created_at: Date;
}

interface Fixture {
  clients: Client[];
  outcomes: OutcomeRow[];
  messages: MessageRow[];
}

function fixtureFor(coachId: string): Fixture {
  const now = new Date('2026-05-06T00:00:00Z');
  if (coachId === 'coach-A') {
    // 5 long-tenured clients (assigned 75 days ago) all retained.
    // 75d sits inside the retention window (last 90d) AND past the
    // 60-day horizon, so they count for both retention and risk-delta.
    const clients: Client[] = Array.from({ length: 5 }).map((_, i) => ({
      id: `A-${i}`,
      coach_id: 'coach-A',
      role: 'student' as const,
      deleted_at: null,
      created_at: new Date(now.getTime() - 75 * DAY_MS),
      archived_at: null,
    }));
    // 4 of 5 enrolled in last 120 days completed 90-day program.
    const outcomes: OutcomeRow[] = clients.slice(0, 4).map((c) => ({
      user_id: c.id,
      outcome_type: 'completed_90day' as const,
      labelled_at: new Date(now.getTime() - 5 * DAY_MS),
      coach_id: 'coach-A',
    }));
    // Healthy engagement: 12 messages each over the last 28 days
    // (~3/week per client; cap is 5/week, so all of it counts).
    const messages: MessageRow[] = clients.flatMap((c) =>
      Array.from({ length: 12 }).map((_, i) => ({
        coach_id: 'coach-A',
        client_id: c.id,
        created_at: new Date(now.getTime() - i * 2 * DAY_MS),
      })),
    );
    return { clients, outcomes, messages };
  }

  if (coachId === 'coach-B') {
    const clients: Client[] = Array.from({ length: 4 }).map((_, i) => ({
      id: `B-${i}`,
      coach_id: 'coach-B',
      role: 'student' as const,
      deleted_at: null,
      created_at: new Date(now.getTime() - 70 * DAY_MS),
      archived_at: i === 3 ? new Date(now.getTime() - 10 * DAY_MS) : null,
    }));
    // 2 of 4 completed
    const outcomes: OutcomeRow[] = clients.slice(0, 2).map((c) => ({
      user_id: c.id,
      outcome_type: 'completed_90day' as const,
      labelled_at: new Date(now.getTime() - 5 * DAY_MS),
      coach_id: 'coach-B',
    }));
    const messages: MessageRow[] = clients.flatMap((c) =>
      Array.from({ length: 4 }).map((_, i) => ({
        coach_id: 'coach-B',
        client_id: c.id,
        created_at: new Date(now.getTime() - i * 2 * DAY_MS),
      })),
    );
    return { clients, outcomes, messages };
  }

  // coach-C — bottom of the pack.
  const clients: Client[] = Array.from({ length: 3 }).map((_, i) => ({
    id: `C-${i}`,
    coach_id: 'coach-C',
    role: 'student' as const,
    deleted_at: null,
    created_at: new Date(now.getTime() - 80 * DAY_MS),
    archived_at: i === 0 ? new Date(now.getTime() - 30 * DAY_MS) : null,
  }));
  const outcomes: OutcomeRow[] = []; // no completions
  const messages: MessageRow[] = []; // no messages
  return { clients, outcomes, messages };
}

// `in` helper supporting both the old `coach_id` filter and the new EFF-3
// `id: { in }` / `client_id: { in }` / `user_id: { in }` filters.
function inList(filter: any): string[] | null {
  if (filter && Array.isArray(filter.in)) return filter.in as string[];
  return null;
}

function buildPrisma(fixtures: Fixture[]) {
  const allClients = fixtures.flatMap((f) => f.clients);
  const allOutcomes = fixtures.flatMap((f) => f.outcomes);
  const allMessages = fixtures.flatMap((f) => f.messages);
  return {
    user: {
      findMany: jest.fn(async ({ where }: any) => {
        const ids = inList(where.id);
        return allClients.filter((c) => {
          if (ids !== null) {
            if (!ids.includes(c.id)) return false;
          } else if (c.coach_id !== where.coach_id) {
            return false;
          }
          if (where.role && c.role !== where.role) return false;
          if (where.deleted_at === null && c.deleted_at !== null) return false;
          return true;
        });
      }),
      count: jest.fn(async ({ where }: any) => {
        const ids = inList(where.id);
        return allClients.filter((c) => {
          if (ids !== null) {
            if (!ids.includes(c.id)) return false;
          } else if (c.coach_id !== where.coach_id) {
            return false;
          }
          if (where.role && c.role !== where.role) return false;
          if (where.created_at?.gte && c.created_at < where.created_at.gte) return false;
          return true;
        }).length;
      }),
    },
    clientOutcome: {
      count: jest.fn(async ({ where }: any) => {
        const ids = inList(where.user_id);
        return allOutcomes.filter((o) => {
          if (o.outcome_type !== where.outcome_type) return false;
          if (where.labelled_at?.gte && o.labelled_at < where.labelled_at.gte) return false;
          if (ids !== null) {
            if (!ids.includes(o.user_id)) return false;
          } else if (where.user) {
            if (o.coach_id !== where.user.coach_id) return false;
          }
          return true;
        }).length;
      }),
    },
    // A client's own score: the service must ask for none of these.
    ptmPrediction: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      groupBy: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    coachMessage: {
      groupBy: jest.fn(async ({ where }: any) => {
        const ids = inList(where.client_id);
        const grouped = new Map<string, number>();
        for (const m of allMessages) {
          if (ids !== null) {
            if (!ids.includes(m.client_id)) continue;
          } else if (m.coach_id !== where.coach_id) {
            continue;
          }
          if (where.created_at?.gte && m.created_at < where.created_at.gte) continue;
          grouped.set(m.client_id, (grouped.get(m.client_id) ?? 0) + 1);
        }
        return Array.from(grouped.entries()).map(([client_id, count]) => ({
          client_id,
          _count: { _all: count },
        }));
      }),
    },
    coachEffectivenessScore: {
      create: jest.fn(async ({ data }: any) => ({
        id: `ces-${data.coach_id}-${Date.now()}`,
        ...data,
        computed_at: new Date('2026-05-06T05:00:00Z'),
      })),
    },
  };
}

// EFF-3: a stub SubCoachScopeService. By default it mirrors the OLD naive
// behaviour (head coach → every client whose coach_id = coachId) so the
// pre-existing assertions stay green. Tests that need sub-coach scoping pass
// an explicit override map.
function buildScope(fixtures: Fixture[], override?: Record<string, string[]>) {
  const allClients = fixtures.flatMap((f) => f.clients);
  return {
    getAuthorizedClientIds: jest.fn(async (coachId: string) => {
      if (override && override[coachId]) return override[coachId];
      return allClients
        .filter((c) => c.coach_id === coachId && c.deleted_at === null)
        .map((c) => c.id);
    }),
    isSubCoach: jest.fn(async () => false),
    getHeadCoachIdForSubCoach: jest.fn(async () => null),
    canAccessClient: jest.fn(async () => true),
  };
}

function makeService(fixtures: Fixture[], override?: Record<string, string[]>) {
  const prisma = buildPrisma(fixtures);
  const scope = buildScope(fixtures, override);
  const svc = new CoachEffectivenessService(prisma as any, scope as any);
  return { prisma, scope, svc };
}

describe('CoachEffectivenessService', () => {
  it('orders coaches A > B > C by composed score', async () => {
    const fixtures = ['coach-A', 'coach-B', 'coach-C'].map(fixtureFor);
    const { svc } = makeService(fixtures);
    const now = new Date('2026-05-06T00:00:00Z');

    const a = await svc.score('coach-A', now);
    const b = await svc.score('coach-B', now);
    const c = await svc.score('coach-C', now);

    expect(a.score).toBeGreaterThan(b.score);
    expect(b.score).toBeGreaterThan(c.score);
  });

  it('persists factors blob with the three components and no other, as basis v2', async () => {
    const fixtures = ['coach-A'].map(fixtureFor);
    const { prisma, svc } = makeService(fixtures);
    const now = new Date('2026-05-06T00:00:00Z');

    await svc.score('coach-A', now);
    const call = prisma.coachEffectivenessScore.create.mock.calls[0][0];
    const factors = call.data.factors as { components: Array<{ key: string }> };
    const keys = factors.components.map((f) => f.key);
    expect(keys).toEqual(['completion', 'retention', 'engagement']);
    expect(call.data.basis).toBe('v2');
  });

  it('returns empty_roster factor when coach has no clients', async () => {
    const { prisma, svc } = makeService([]);
    const out = await svc.score('coach-empty', new Date('2026-05-06T00:00:00Z'));
    expect(out.score).toBe(0);
    expect(out.bucket).toBe('developing');
    const factors = prisma.coachEffectivenessScore.create.mock.calls[0][0].data.factors as {
      components: Array<{ key: string }>;
    };
    expect(factors.components[0].key).toBe('empty_roster');
  });

  it('bucketFor snaps to documented thresholds', () => {
    expect(bucketFor(0)).toBe('developing');
    expect(bucketFor(49.9)).toBe('developing');
    expect(bucketFor(50)).toBe('consistent');
    expect(bucketFor(74.9)).toBe('consistent');
    expect(bucketFor(75)).toBe('high-performer');
    expect(bucketFor(100)).toBe('high-performer');
  });
});

// ── EFF-3: sub-coach roster scoping ──────────────────────────────────────
describe('CoachEffectivenessService — EFF-3 sub-coach roster scoping', () => {
  const now = new Date('2026-05-06T00:00:00Z');

  it('scores a sub-coach against their ASSIGNED roster, not coach_id', async () => {
    // coach-A owns 5 clients (A-0..A-4). The sub-coach is assigned only a
    // subset (A-0, A-1) via SubCoachScopeService. The naive coach_id filter
    // would have returned 0 clients for the sub-coach (its coach_id never
    // equals A-0/A-1's coach_id) → empty_roster → score 0.
    const fixtures = ['coach-A'].map(fixtureFor);
    const { svc, scope } = makeService(fixtures, {
      'sub-1': ['A-0', 'A-1'],
    });

    const sub = await svc.score('sub-1', now);

    expect(scope.getAuthorizedClientIds).toHaveBeenCalledWith('sub-1');
    // Non-empty roster → real components, not the empty_roster sentinel.
    const factors = sub.factors as unknown as {
      components: Array<{ key: string; sample_size?: number }>;
    };
    const keys = factors.components.map((f) => f.key);
    expect(keys).not.toContain('empty_roster');
    // The sample sizes reflect the 2 assigned clients only.
    expect(factors.components.map((f) => f.sample_size)).toEqual([2, 2, 2]);
    expect(sub.score).toBeGreaterThan(0);
  });

  it('head coach and sub-coach on the same team produce DIFFERENT rosters', async () => {
    const fixtures = ['coach-A'].map(fixtureFor);
    const { svc, scope } = makeService(fixtures, {
      // head sees full roster; sub sees a strict subset.
      'coach-A': ['A-0', 'A-1', 'A-2', 'A-3', 'A-4'],
      'sub-1': ['A-0'],
    });

    const head = await svc.score('coach-A', now);
    const sub = await svc.score('sub-1', now);

    const sampleFor = (s: typeof head, key: string) =>
      (
        s.factors as unknown as { components: Array<{ key: string; sample_size?: number }> }
      ).components.find((f) => f.key === key)?.sample_size;

    expect(sampleFor(head, 'retention')).toBe(5);
    expect(sampleFor(sub, 'retention')).toBe(1);
    expect(scope.getAuthorizedClientIds).toHaveBeenCalledWith('coach-A');
    expect(scope.getAuthorizedClientIds).toHaveBeenCalledWith('sub-1');
  });

  it('sub-coach with no assignments scores empty_roster (0)', async () => {
    const fixtures = ['coach-A'].map(fixtureFor);
    const { svc } = makeService(fixtures, { 'sub-empty': [] });
    const out = await svc.score('sub-empty', now);
    expect(out.score).toBe(0);
    expect(out.bucket).toBe('developing');
  });
});

// ── A client's own score does not grade the coach (DECISION 7951494029) ───
describe("CoachEffectivenessService: a client's own score", () => {
  const now = new Date('2026-05-06T00:00:00Z');

  it('is never read, for any coach', async () => {
    const { prisma, svc } = makeService(['coach-A', 'coach-B', 'coach-C'].map(fixtureFor));
    for (const id of ['coach-A', 'coach-B', 'coach-C']) await svc.score(id, now);
    for (const read of Object.values(prisma.ptmPrediction)) expect(read).not.toHaveBeenCalled();
  });

  it('the three weights are 40, 33 and 27 and add up to 100 percent', () => {
    const c = COACH_EFFECTIVENESS_CONSTANTS;
    const weights = Object.entries(c).filter(([key]) => key.startsWith('WEIGHT_'));
    expect(Object.fromEntries(weights)).toEqual({
      WEIGHT_COMPLETION: 0.4,
      WEIGHT_RETENTION: 0.33,
      WEIGHT_ENGAGEMENT: 0.27,
    });
    expect(weights.reduce((sum, [, weight]) => sum + weight, 0)).toBeCloseTo(1, 10);
  });

  it('a full mark on all three is 100', async () => {
    const full = fixtureFor('coach-A');
    full.outcomes = full.clients.map((c) => ({ ...full.outcomes[0], user_id: c.id }));
    full.messages = full.clients.flatMap((c) =>
      Array.from({ length: 20 }, () => ({ ...full.messages[0], client_id: c.id })),
    );
    const { svc } = makeService([full]);
    expect(await svc.score('coach-A', now)).toMatchObject({ score: 100, bucket: 'high-performer' });
  });

  it('asks the database as often for five clients as for one (EFF-1: no read per client)', async () => {
    const reads = async (roster: string[]) => {
      const { prisma, svc } = makeService([fixtureFor('coach-A')], { 'coach-A': roster });
      await svc.score('coach-A', now);
      return [prisma.user, prisma.clientOutcome, prisma.coachMessage]
        .flatMap((model) => Object.values(model))
        .reduce((sum, read) => sum + read.mock.calls.length, 0);
    };
    expect(await reads(['A-0', 'A-1', 'A-2', 'A-3', 'A-4'])).toBe(await reads(['A-0']));
  });
});
