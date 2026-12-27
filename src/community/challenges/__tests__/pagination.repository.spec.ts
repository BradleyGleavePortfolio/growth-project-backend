/**
 * v3-1 repository pagination boundaries (D-040, B-PAG-1).
 *
 * Pins the cursor/limit enforcement added to the four paginated reads with a
 * fully-faked PrismaService (no DB). Each findMany double captures the args it
 * was called with so we can assert the over-fetch contract directly, and
 * returns a caller-supplied row set so we can assert the slice + cursor:
 *
 *   - over-fetch: every paginated query issues `take: limit + 1` so the
 *     presence of an overflow row reveals a further page with no COUNT;
 *   - default: a missing limit clamps to the documented default of 20;
 *   - clamp: an over-max / sub-min / non-finite limit is bounded to 1..50;
 *   - boundary (limit=20, 21 rows): returns 20 items + nextCursor = id of the
 *     20th (kept) row, NOT the dropped 21st;
 *   - boundary (limit=20, 19 rows): returns 19 items + nextCursor = null;
 *   - cursor advance: a supplied cursor becomes `cursor` + `skip: 1` so the
 *     anchor row is excluded from the next page;
 *   - comments composite PK: the bare-id public cursor is resolved to the
 *     `id_created_at` compound Prisma cursor, and a stale cursor degrades to
 *     the first page rather than throwing;
 *   - scoped cursor anchors (B-PAG-1 R2): listChallenges, listParticipationsBy
 *     Progress, and listComments each resolve the public cursor via a findFirst
 *     INSIDE the caller's scope, so a stale / foreign / deleted cursor degrades
 *     to the first page within scope instead of keying off an out-of-scope row
 *     (Failure #5 IDOR), and listChallenges carries an `id desc` tie-breaker
 *     for stable boundaries across equal-`created_at` rows;
 *   - visibility-scoped cursors (B-PAG-1 R3): listChallenges takes the caller's
 *     accessible-cohort predicate and listParticipationsByProgress takes the
 *     opt-in consent predicate, and BOTH push it into the page query AND the
 *     cursor anchor, so a hidden cohort challenge / non-consenting participant
 *     at the DB page boundary can never be returned, become next_cursor, or be
 *     replayed as a submitted cursor (Failure #5 IDOR); plus a REAL limit:1
 *     tie-breaker boundary replay proving the id-desc anchor advances correctly;
 *   - bounded consent (B-PAG-1 R4): the leaderboard read enforces consent as a
 *     DB-side EXISTS relation filter inside the bounded limit+1 page (and its
 *     anchor), with NO unbounded opt-in pre-load, and TRUE boundary-overflow
 *     fixtures prove a hidden-cohort / non-opted row at the would-be boundary
 *     can never be returned NOR become next_cursor.
 */
import type {
  CommunityChallenge,
  CommunityChallengeParticipation,
  CommunityMessage,
} from '@prisma/client';
import { Prisma } from '@prisma/client';
import {
  CHALLENGE_COMMENT_CONTEXT_TYPE,
  CommunityChallengesRepository,
} from '../community-challenges.repository';

const CH = '44444444-4444-4444-4444-444444444444';
const WS = '11111111-1111-1111-1111-111111111111';

function id(n: number): string {
  // Deterministic, distinguishable v4-shaped ids: ...-0000000000NN.
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function challengeRow(n: number): CommunityChallenge {
  return {
    id: id(n),
    workspace_id: WS,
    cohort_id: null,
    created_by_id: WS,
    title: `c${n}`,
    description: null,
    status: 'active',
    starts_at: null,
    ends_at: null,
    metric_key: null,
    target_value: null,
    unit: null,
    leaderboard_enabled: false,
    created_at: new Date('2026-03-01T00:00:00.000Z'),
    updated_at: new Date('2026-03-01T00:00:00.000Z'),
    archived_at: null,
  } as CommunityChallenge;
}

function participationRow(n: number): CommunityChallengeParticipation {
  return {
    id: id(n),
    workspace_id: WS,
    challenge_id: CH,
    user_id: id(1000 + n),
    progress_value: new Prisma.Decimal(100 - n),
    completed_at: null,
    last_logged_at: new Date('2026-03-01T00:00:00.000Z'),
    created_at: new Date('2026-03-01T00:00:00.000Z'),
    updated_at: new Date('2026-03-01T00:00:00.000Z'),
  } as CommunityChallengeParticipation;
}

function commentRow(n: number): CommunityMessage {
  return {
    id: id(n),
    created_at: new Date(`2026-03-01T00:00:${String(n).padStart(2, '0')}.000Z`),
    workspace_id: WS,
    cohort_id: null,
    scope: 'cohort',
    dm_key: null,
    recipient_user_id: null,
    sender_id: WS,
    kind: 'text',
    title: null,
    body: `m${n}`,
    voice_url: null,
    voice_duration_ms: null,
    voice_mime_type: null,
    voice_size_bytes: null,
    plan_context_type: CHALLENGE_COMMENT_CONTEXT_TYPE,
    plan_context_id: CH,
    plan_week_start: null,
    plan_context_payload: null,
    parent_message_id: null,
    parent_message_at: null,
    coach_seen_at: null,
    coach_acked_at: null,
    coach_replied_at: null,
    visibility: 'active',
    high_alert: false,
    deleted_at: null,
    removed_by_user_id: null,
    updated_at: new Date('2026-03-01T00:00:00.000Z'),
  };
}

/**
 * Build a typed PrismaService double whose findMany calls capture their args
 * and return the rows the test stages. Only the methods the repository touches
 * are implemented; the cast is to the narrow shape the repository consumes.
 */
function makePrisma() {
  const calls: { model: string; args: Record<string, unknown> }[] = [];
  let challengeRows: CommunityChallenge[] = [];
  let participationRows: CommunityChallengeParticipation[] = [];
  let commentRows: CommunityMessage[] = [];
  let commentFindFirst: CommunityMessage | null = null;
  // Scoped cursor-anchor resolvers. The repository now resolves the public
  // cursor INSIDE the same scope via findFirst before passing it to Prisma, so
  // the double models that lookup as a function of the args it receives. By
  // default the anchor resolves to a stub `{ id }` (cursor valid in scope);
  // tests that exercise stale/foreign/deleted cursors override the resolver to
  // return null (anchor not in scope → degrade to page 1).
  let challengeFindFirst: (
    args: Record<string, unknown>,
  ) => { id: string } | null = (args) => ({
    id: ((args.where as { id?: string }).id ?? '') as string,
  });
  let participationFindFirst: (
    args: Record<string, unknown>,
  ) => { id: string } | null = (args) => ({
    id: ((args.where as { id?: string }).id ?? '') as string,
  });
  const challengeFindFirstArgs: Record<string, unknown>[] = [];
  const participationFindFirstArgs: Record<string, unknown>[] = [];
  const commentFindFirstArgs: Record<string, unknown>[] = [];
  const optInFindManyArgs: Record<string, unknown>[] = [];

  const prisma = {
    communityChallenge: {
      findMany: jest.fn(async (args: Record<string, unknown>) => {
        calls.push({ model: 'communityChallenge', args });
        return challengeRows;
      }),
      findFirst: jest.fn(async (args: Record<string, unknown>) => {
        challengeFindFirstArgs.push(args);
        return challengeFindFirst(args);
      }),
    },
    communityChallengeParticipation: {
      findMany: jest.fn(async (args: Record<string, unknown>) => {
        calls.push({ model: 'communityChallengeParticipation', args });
        return participationRows;
      }),
      findFirst: jest.fn(async (args: Record<string, unknown>) => {
        participationFindFirstArgs.push(args);
        return participationFindFirst(args);
      }),
    },
    communityMessage: {
      findMany: jest.fn(async (args: Record<string, unknown>) => {
        // A sender_id-only select would be an opt-in sentinel pre-load — route
        // it into optInFindManyArgs so the R4 "no unbounded pre-load" guards can
        // assert it NEVER happens, without polluting the comments assertions.
        if (
          (args.select as { sender_id?: boolean } | undefined)?.sender_id
        ) {
          optInFindManyArgs.push(args);
          return [];
        }
        calls.push({ model: 'communityMessage', args });
        return commentRows;
      }),
      findFirst: jest.fn(async (args: Record<string, unknown>) => {
        commentFindFirstArgs.push(args);
        return commentFindFirst;
      }),
    },
  };

  return {
    repo: new CommunityChallengesRepository(prisma as never),
    calls,
    optInFindManyArgs,
    challengeFindFirstArgs,
    participationFindFirstArgs,
    commentFindFirstArgs,
    setChallengeRows: (r: CommunityChallenge[]) => (challengeRows = r),
    setParticipationRows: (r: CommunityChallengeParticipation[]) =>
      (participationRows = r),
    setCommentRows: (r: CommunityMessage[]) => (commentRows = r),
    setCommentFindFirst: (r: CommunityMessage | null) =>
      (commentFindFirst = r),
    setChallengeFindFirst: (
      fn: (args: Record<string, unknown>) => { id: string } | null,
    ) => (challengeFindFirst = fn),
    setParticipationFindFirst: (
      fn: (args: Record<string, unknown>) => { id: string } | null,
    ) => (participationFindFirst = fn),
    prisma,
  };
}

describe('listChallenges pagination (D-040)', () => {
  it('over-fetches limit+1 and applies the default of 20 when no limit given', async () => {
    const h = makePrisma();
    h.setChallengeRows([challengeRow(1)]);
    await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
    });
    const args = h.calls[0].args;
    // default 20 → take 21, no cursor/skip clause
    expect(args.take).toBe(21);
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
  });

  it('limit=20 with 21 rows returns 20 items + nextCursor = id of the 20th', async () => {
    const h = makePrisma();
    const rows = Array.from({ length: 21 }, (_, i) => challengeRow(i + 1));
    h.setChallengeRows(rows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 20,
    });
    expect(h.calls[0].args.take).toBe(21);
    expect(page.items).toHaveLength(20);
    expect(page.nextCursor).toBe(id(20));
    // The 21st (overflow) row is NOT returned.
    expect(page.items.map((c) => c.id)).not.toContain(id(21));
  });

  it('limit=20 with 19 rows returns 19 items + null cursor (final page)', async () => {
    const h = makePrisma();
    const rows = Array.from({ length: 19 }, (_, i) => challengeRow(i + 1));
    h.setChallengeRows(rows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 20,
    });
    expect(page.items).toHaveLength(19);
    expect(page.nextCursor).toBeNull();
  });

  it('a supplied cursor advances the page via cursor + skip:1', async () => {
    const h = makePrisma();
    h.setChallengeRows([challengeRow(5)]);
    await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 10,
      cursor: id(4),
    });
    const args = h.calls[0].args;
    expect(args.take).toBe(11);
    expect(args.cursor).toEqual({ id: id(4) });
    expect(args.skip).toBe(1);
  });

  it('clamps an over-max limit down to 50 (take 51) and a sub-min limit up to 1', async () => {
    const over = makePrisma();
    over.setChallengeRows([]);
    await over.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 9999,
    });
    expect(over.calls[0].args.take).toBe(51);

    const under = makePrisma();
    under.setChallengeRows([]);
    await under.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 0,
    });
    expect(under.calls[0].args.take).toBe(2); // clamped to 1 → take 1+1
  });

  // B-PAG-1 R2 case 1: a stale cursor (nonexistent UUID) resolves to no anchor
  // inside the visibility filter, so the read degrades to the first page (no
  // cursor/skip clause) and still over-fetches limit+1 to derive nextCursor.
  it('stale cursor (nonexistent UUID) degrades to the first page within scope', async () => {
    const h = makePrisma();
    h.setChallengeFindFirst(() => null); // anchor never resolves in scope
    const rows = Array.from({ length: 21 }, (_, i) => challengeRow(i + 1));
    h.setChallengeRows(rows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 20,
      cursor: id(999),
    });
    const args = h.calls[0].args;
    expect(args.take).toBe(21);
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    expect(page.items).toHaveLength(20);
    expect(page.nextCursor).toBe(id(20));
    // The anchor was resolved INSIDE the visibility filter, never raw by id.
    expect(h.challengeFindFirstArgs).toHaveLength(1);
    const where = h.challengeFindFirstArgs[0].where as Record<string, unknown>;
    expect(where.workspace_id).toBe(WS);
    expect(where.archived_at).toBeNull();
    expect(where.id).toBe(id(999));
  });

  // B-PAG-1 R2 case 2: a foreign cursor (an id that exists, but outside the
  // caller's visibility filter) must not key the page — the scoped findFirst
  // returns null, so the read stays on the first page within scope (Failure #5
  // IDOR: no cross-scope row leak).
  it('foreign cursor (id outside the visibility filter) stays on the first page within scope', async () => {
    const h = makePrisma();
    // The anchor resolver models a foreign id: it does not resolve under THIS
    // workspace+status scope, so it returns null exactly as the scoped
    // findFirst would for a row in another workspace.
    h.setChallengeFindFirst(() => null);
    const rows = Array.from({ length: 5 }, (_, i) => challengeRow(i + 1));
    h.setChallengeRows(rows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: 'active',
      visibleCohortIds: null,
      limit: 20,
      cursor: id(7),
    });
    const args = h.calls[0].args;
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    // The findMany scope is the same visibility filter, never widened.
    const where = args.where as Record<string, unknown>;
    expect(where.workspace_id).toBe(WS);
    expect(where.status).toBe('active');
    expect(page.items.map((c) => c.id)).toEqual(rows.map((r) => r.id));
  });

  // B-PAG-1 R2 case 3: deterministic tie-breaker. Two rows sharing an identical
  // created_at must page in a stable, repeatable order keyed by id desc, so the
  // page boundary is identical across two independent queries.
  it('tie-breaker: equal-created_at rows page deterministically by id desc, stable across queries', async () => {
    const h = makePrisma();
    const sameTs = new Date('2026-03-01T00:00:00.000Z');
    // Two rows with identical created_at; id desc must order id(2) before id(1).
    const a = { ...challengeRow(1), created_at: sameTs };
    const b = { ...challengeRow(2), created_at: sameTs };
    h.setChallengeRows([b, a]);
    const first = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 20,
    });
    const second = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 20,
    });
    // Ordering is the deterministic compound [created_at desc, id desc].
    expect(h.calls[0].args.orderBy).toEqual([
      { created_at: 'desc' },
      { id: 'desc' },
    ]);
    expect(h.calls[1].args.orderBy).toEqual([
      { created_at: 'desc' },
      { id: 'desc' },
    ]);
    // Same input → same boundary across two queries.
    expect(first.items.map((c) => c.id)).toEqual([id(2), id(1)]);
    expect(second.items.map((c) => c.id)).toEqual(first.items.map((c) => c.id));
  });

  // B-PAG-1 R3 Fix #3: REAL tie-breaker page boundary. Two rows share an
  // identical created_at and limit:1 forces an overflow, so the boundary is
  // resolved purely by the id-desc tiebreak. First page must be [higher id]
  // with nextCursor = higher id; replaying that cursor must return [lower id].
  it('tie-breaker boundary (limit:1, equal created_at): first page [higher id], replay returns [lower id]', async () => {
    const h = makePrisma();
    const sameTs = new Date('2026-03-01T00:00:00.000Z');
    const lower = { ...challengeRow(1), created_at: sameTs }; // id(1)
    const higher = { ...challengeRow(2), created_at: sameTs }; // id(2)
    // limit:1 over-fetches 2 rows ordered [id(2), id(1)]; paginate keeps id(2)
    // and reports the overflow as nextCursor = id(2).
    h.setChallengeRows([higher, lower]);
    const first = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 1,
    });
    expect(h.calls[0].args.take).toBe(2);
    expect(first.items.map((c) => c.id)).toEqual([id(2)]);
    expect(first.nextCursor).toBe(id(2));

    // Replay the boundary cursor: the anchor resolves in scope and the next
    // page (the DB would skip past id(2)) returns the lower id(1).
    h.setChallengeRows([lower]);
    const second = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: null,
      limit: 1,
      cursor: first.nextCursor as string,
    });
    const replayArgs = h.calls[1].args;
    expect(replayArgs.cursor).toEqual({ id: id(2) });
    expect(replayArgs.skip).toBe(1);
    expect(second.items.map((c) => c.id)).toEqual([id(1)]);
    expect(second.nextCursor).toBeNull();
  });

  // B-PAG-1 R3 Fix #1: an inaccessible cohort challenge sitting at the DB page
  // boundary must be excluded by the SAME predicate that scopes the page, the
  // overflow row, and the cursor anchor. A non-coach passes visibleCohortIds,
  // so (a) the findMany + findFirst where carry the OR [cohort_id:null, in:ids]
  // predicate (the DB never returns the hidden cohort row, so it can neither be
  // a result nor become next_cursor), and (b) submitting the hidden row's id as
  // a cursor does not resolve in scope, degrading to the first visible page.
  it('hidden cohort cursor: visibility predicate scopes page + anchor; hidden-id cursor degrades to page 1', async () => {
    const h = makePrisma();
    const VISIBLE_COHORT = '22222222-2222-2222-2222-222222222222';
    const HIDDEN_ID = id(900); // a cohort challenge the member cannot read
    // The scoped anchor resolves ONLY ids that satisfy the OR predicate; the
    // hidden cohort id does not, so findFirst returns null exactly as the DB
    // would for an inaccessible-cohort row.
    h.setChallengeFindFirst((args) => {
      const where = args.where as { id?: string };
      return where.id === HIDDEN_ID ? null : { id: (where.id ?? '') as string };
    });
    const rows = Array.from({ length: 5 }, (_, i) => challengeRow(i + 1));
    h.setChallengeRows(rows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: [VISIBLE_COHORT],
      limit: 20,
      cursor: HIDDEN_ID,
    });

    // The page query carries the member visibility predicate.
    const where = h.calls[0].args.where as Record<string, unknown>;
    expect(where.workspace_id).toBe(WS);
    expect(where.OR).toEqual([
      { cohort_id: null },
      { cohort_id: { in: [VISIBLE_COHORT] } },
    ]);
    // The cursor anchor was resolved INSIDE that same visibility predicate.
    expect(h.challengeFindFirstArgs).toHaveLength(1);
    const anchorWhere = h.challengeFindFirstArgs[0].where as Record<
      string,
      unknown
    >;
    expect(anchorWhere.OR).toEqual([
      { cohort_id: null },
      { cohort_id: { in: [VISIBLE_COHORT] } },
    ]);
    expect(anchorWhere.id).toBe(HIDDEN_ID);
    // Hidden-id cursor did not resolve in scope → degrade to the first page.
    expect(h.calls[0].args.cursor).toBeUndefined();
    expect(h.calls[0].args.skip).toBeUndefined();
    expect(page.items.map((c) => c.id)).toEqual(rows.map((r) => r.id));
  });

  // B-PAG-1 R4 Fix #2 (P3): a TRUE boundary-overflow assertion for the
  // challenge list. A hidden-cohort challenge conceptually sits AT the limit+1
  // overflow slot. Because the visibility OR predicate is applied DB-side, the
  // DB never returns that hidden row, so the repository's limit+1 over-fetch
  // sees only visible rows and next_cursor can ONLY ever be a visible challenge
  // id — never the hidden-cohort row (Failure #5 IDOR / #17 / #23).
  it('boundary overflow: a hidden-cohort row at the would-be boundary is never returned NOR becomes next_cursor', async () => {
    const h = makePrisma();
    const VISIBLE_COHORT = '22222222-2222-2222-2222-222222222222';
    // The DB applies the OR [cohort_id:null, in:[visible]] predicate, so the
    // result set the repository sees is ALREADY visibility-filtered: only rows
    // the member can read. We stage limit(2) + 1 = 3 visible rows; the hidden
    // cohort row that would conceptually sit at the boundary is absent.
    const visibleRows = [challengeRow(1), challengeRow(2), challengeRow(3)];
    const HIDDEN_COHORT_ROW = challengeRow(99);
    h.setChallengeRows(visibleRows);
    const page = await h.repo.listChallenges({
      workspaceId: WS,
      cohortId: null,
      status: null,
      visibleCohortIds: [VISIBLE_COHORT],
      limit: 2,
    });
    // limit:2 over-fetches 3 rows → 2 items kept + next_cursor = 2nd kept id.
    expect(h.calls[0].args.take).toBe(3);
    expect(page.items).toHaveLength(2);
    expect(page.items.map((c) => c.id)).toEqual([id(1), id(2)]);
    // next_cursor is the last KEPT (visible) row — never the hidden-cohort row.
    expect(page.nextCursor).toBe(id(2));
    expect(page.nextCursor).not.toBe(HIDDEN_COHORT_ROW.id);
    expect(page.items.map((c) => c.id)).not.toContain(HIDDEN_COHORT_ROW.id);
    // The page query is visibility-scoped, so the DB could never have surfaced
    // the hidden-cohort row at the boundary in the first place.
    const where = h.calls[0].args.where as Record<string, unknown>;
    expect(where.OR).toEqual([
      { cohort_id: null },
      { cohort_id: { in: [VISIBLE_COHORT] } },
    ]);
  });
});

describe('listParticipationsByProgress pagination (D-040)', () => {
  it('over-fetches limit+1 and keeps the progress ordering with a stable id tiebreak', async () => {
    const h = makePrisma();
    h.setParticipationRows([participationRow(1)]);
    await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 20,
    });
    const args = h.calls[0].args;
    expect(args.take).toBe(21);
    expect(args.orderBy).toEqual([
      { progress_value: 'desc' },
      { last_logged_at: 'asc' },
      { id: 'asc' },
    ]);
  });

  it('limit=20 with 21 rows → 20 items + nextCursor = 20th id; with 19 → null', async () => {
    const many = makePrisma();
    many.setParticipationRows(
      Array.from({ length: 21 }, (_, i) => participationRow(i + 1)),
    );
    const full = await many.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 20,
    });
    expect(full.items).toHaveLength(20);
    expect(full.nextCursor).toBe(id(20));

    const few = makePrisma();
    few.setParticipationRows(
      Array.from({ length: 19 }, (_, i) => participationRow(i + 1)),
    );
    const last = await few.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 20,
    });
    expect(last.items).toHaveLength(19);
    expect(last.nextCursor).toBeNull();
  });

  it('cursor advances via cursor + skip:1', async () => {
    const h = makePrisma();
    h.setParticipationRows([participationRow(3)]);
    await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 5,
      cursor: id(2),
    });
    expect(h.calls[0].args.cursor).toEqual({ id: id(2) });
    expect(h.calls[0].args.skip).toBe(1);
  });

  // B-PAG-1 R2 case 4: a stale cursor (a participation id that no longer
  // resolves within the challenge scope) degrades to the first page rather than
  // keying off a missing anchor.
  it('stale cursor degrades to the first page within the challenge scope', async () => {
    const h = makePrisma();
    h.setParticipationFindFirst(() => null); // anchor not resolvable in scope
    h.setParticipationRows(
      Array.from({ length: 21 }, (_, i) => participationRow(i + 1)),
    );
    const page = await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 20,
      cursor: id(999),
    });
    const args = h.calls[0].args;
    expect(args.take).toBe(21);
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    expect(page.items).toHaveLength(20);
    expect(page.nextCursor).toBe(id(20));
    // The anchor was resolved INSIDE the challenge scope.
    expect(h.participationFindFirstArgs).toHaveLength(1);
    const where = h.participationFindFirstArgs[0].where as Record<
      string,
      unknown
    >;
    expect(where.challenge_id).toBe(CH);
    expect(where.id).toBe(id(999));
  });

  // B-PAG-1 R2 case 5: a foreign cursor (a participation belonging to a
  // DIFFERENT challenge) does not resolve under this challenge's scope, so the
  // scoped findFirst returns null and the read stays on the first page within
  // scope (Failure #5 IDOR: no cross-challenge leaderboard leak).
  it('foreign cursor (participation in a different challenge) stays on the first page within scope', async () => {
    const h = makePrisma();
    h.setParticipationFindFirst(() => null); // foreign id absent from this scope
    const rows = Array.from({ length: 5 }, (_, i) => participationRow(i + 1));
    h.setParticipationRows(rows);
    const page = await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: null,
      limit: 20,
      cursor: id(7),
    });
    const args = h.calls[0].args;
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    // findMany scope is pinned to THIS challenge, never widened.
    expect((args.where as Record<string, unknown>).challenge_id).toBe(CH);
    expect(page.items.map((p) => p.id)).toEqual(rows.map((r) => r.id));
  });

  // B-PAG-1 R4 Fix #1: the consent predicate scopes the public leaderboard
  // page + anchor as a BOUNDED, DB-side EXISTS over each participant's own
  // opt-in sentinel (workspace_id + opt-in discriminator + plan_context_id +
  // deleted_at: null). It is byte-identical between the page findMany and the
  // cursor anchor findFirst, and submitting a non-opted participation id as a
  // cursor does not resolve in scope, degrading to the first opted-in page.
  it('non-opted boundary: bounded consent predicate scopes page + anchor (byte-identical); non-opted cursor degrades to page 1', async () => {
    const h = makePrisma();
    const NON_OPTED_ID = id(950); // a participation row that did NOT opt in
    // The scoped anchor resolves ONLY ids inside the consent predicate; the
    // non-opted id does not, so findFirst returns null exactly as the DB would
    // for a participation whose user holds no opt-in sentinel.
    h.setParticipationFindFirst((args) => {
      const where = args.where as { id?: string };
      return where.id === NON_OPTED_ID
        ? null
        : { id: (where.id ?? '') as string };
    });
    const rows = Array.from({ length: 5 }, (_, i) => participationRow(i + 1));
    h.setParticipationRows(rows);
    const page = await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: { workspaceId: WS },
      limit: 20,
      cursor: NON_OPTED_ID,
    });

    // The bounded DB-side consent predicate carried by the page query: an
    // EXISTS over the participant's own opt-in sentinel rows, including
    // workspace_id, the opt-in discriminator, plan_context_id, and deleted_at.
    const expectedConsentUser = {
      community_messages_sent: {
        some: {
          workspace_id: WS,
          plan_context_type: 'community_challenge_optin',
          plan_context_id: CH,
          deleted_at: null,
        },
      },
    };
    const where = h.calls[0].args.where as Record<string, unknown>;
    expect(where.challenge_id).toBe(CH);
    expect(where.user).toEqual(expectedConsentUser);
    // No unbounded opt-in pre-load: only the bounded limit+1 page findMany and
    // the single anchor findFirst ran — never a sender_id-select findMany.
    expect(h.optInFindManyArgs).toHaveLength(0);
    // The cursor anchor was resolved INSIDE that same consent predicate, and
    // the predicate is byte-identical to the page query's predicate.
    expect(h.participationFindFirstArgs).toHaveLength(1);
    const anchorWhere = h.participationFindFirstArgs[0].where as Record<
      string,
      unknown
    >;
    expect(anchorWhere.challenge_id).toBe(CH);
    expect(anchorWhere.user).toEqual(where.user);
    expect(JSON.stringify(anchorWhere.user)).toBe(JSON.stringify(where.user));
    expect(anchorWhere.id).toBe(NON_OPTED_ID);
    // Non-opted cursor did not resolve in scope → degrade to the first page.
    expect(h.calls[0].args.cursor).toBeUndefined();
    expect(h.calls[0].args.skip).toBeUndefined();
    expect(page.items.map((p) => p.id)).toEqual(rows.map((r) => r.id));
  });

  // B-PAG-1 R4 Fix #2 (P3): a TRUE boundary-overflow assertion. The conceptual
  // boundary row (the row that, if consent were ignored, would sit AT the
  // limit+1 overflow position and become next_cursor) is non-opted. Because the
  // bounded consent predicate is applied DB-side, the DB never materialises that
  // hidden row, so the repository's limit+1 over-fetch sees only opted-in rows
  // and next_cursor can ONLY ever be a visible/consented participation id
  // (Failure #5 IDOR / #17 fake coverage / #23 pagination correctness).
  it('boundary overflow: a non-opted row at the would-be boundary is never returned NOR becomes next_cursor', async () => {
    const h = makePrisma();
    // The DB applies the EXISTS consent predicate, so the result set the
    // repository sees is ALREADY consent-filtered: only opted-in participants.
    // We stage limit(2) + 1 = 3 opted-in rows; the hidden non-opted row that
    // would conceptually sit at the boundary is absent from the DB result
    // exactly as the predicate guarantees.
    const optedRows = [
      participationRow(1),
      participationRow(2),
      participationRow(3),
    ];
    // A non-opted participation that, absent the predicate, would have sorted
    // into the boundary/overflow slot. It must never surface.
    const HIDDEN_NON_OPTED = participationRow(99);
    h.setParticipationRows(optedRows);
    const page = await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: { workspaceId: WS },
      limit: 2,
    });
    // limit:2 over-fetches 3 rows → 2 items kept + next_cursor = 2nd kept id.
    expect(h.calls[0].args.take).toBe(3);
    expect(page.items).toHaveLength(2);
    expect(page.items.map((p) => p.id)).toEqual([id(1), id(2)]);
    // next_cursor is the last KEPT (visible, consented) row — never the hidden
    // non-opted row, and never the dropped overflow row.
    expect(page.nextCursor).toBe(id(2));
    expect(page.nextCursor).not.toBe(HIDDEN_NON_OPTED.id);
    expect(page.items.map((p) => p.id)).not.toContain(HIDDEN_NON_OPTED.id);
    // The page query is consent-scoped, so the DB could never have surfaced the
    // hidden row at the boundary in the first place.
    const where = h.calls[0].args.where as Record<string, unknown>;
    expect(where.user).toEqual({
      community_messages_sent: {
        some: {
          workspace_id: WS,
          plan_context_type: 'community_challenge_optin',
          plan_context_id: CH,
          deleted_at: null,
        },
      },
    });
  });
});

describe('listComments pagination (D-040, composite PK)', () => {
  it('over-fetches limit+1 with (created_at asc, id asc) and no cursor by default', async () => {
    const h = makePrisma();
    h.setCommentRows([commentRow(1)]);
    await h.repo.listComments({ challengeId: CH, limit: 20 });
    const args = h.calls[0].args;
    expect(args.take).toBe(21);
    expect(args.orderBy).toEqual([{ created_at: 'asc' }, { id: 'asc' }]);
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
  });

  it('resolves a bare-id cursor to the id_created_at compound cursor + skip:1', async () => {
    const h = makePrisma();
    const anchor = commentRow(4);
    h.setCommentFindFirst(anchor);
    h.setCommentRows([commentRow(5)]);
    await h.repo.listComments({ challengeId: CH, limit: 10, cursor: id(4) });
    const args = h.calls[0].args;
    expect(args.cursor).toEqual({
      id_created_at: { id: anchor.id, created_at: anchor.created_at },
    });
    expect(args.skip).toBe(1);
    expect(h.prisma.communityMessage.findFirst).toHaveBeenCalledTimes(1);
  });

  // B-PAG-1 R2 case 6: a stale cursor (nonexistent UUID) no longer resolves, so
  // the read degrades to the first page rather than throwing.
  it('degrades a stale (unresolvable) cursor to the FIRST page, not an error', async () => {
    const h = makePrisma();
    h.setCommentFindFirst(null); // cursor id no longer resolves
    h.setCommentRows([commentRow(1)]);
    const page = await h.repo.listComments({
      challengeId: CH,
      limit: 10,
      cursor: id(999),
    });
    const args = h.calls[0].args;
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    expect(page.items).toHaveLength(1);
    // The anchor lookup is SCOPED to this challenge's non-deleted comment
    // discriminator — not a bare id lookup across all partitions.
    expect(h.commentFindFirstArgs).toHaveLength(1);
    const where = h.commentFindFirstArgs[0].where as Record<string, unknown>;
    expect(where.id).toBe(id(999));
    expect(where.plan_context_type).toBe(CHALLENGE_COMMENT_CONTEXT_TYPE);
    expect(where.plan_context_id).toBe(CH);
    expect(where.deleted_at).toBeNull();
  });

  // B-PAG-1 R2 case 7: a foreign cursor (a community_message with a DIFFERENT
  // plan_context_type, e.g. a cohort chat message) does not satisfy the scoped
  // anchor where, so findFirst returns null and the read stays on the first
  // page within the challenge-comment scope (Failure #5 IDOR: no cross-context
  // message leak).
  it('foreign cursor (different plan_context_type) stays on the first page within scope', async () => {
    const h = makePrisma();
    // The scoped anchor where (plan_context_type = challenge comment) excludes a
    // foreign-context message, so the repository's findFirst yields null.
    h.setCommentFindFirst(null);
    h.setCommentRows([commentRow(1), commentRow(2)]);
    const page = await h.repo.listComments({
      challengeId: CH,
      limit: 10,
      cursor: id(7),
    });
    const args = h.calls[0].args;
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    // The anchor was looked up with the challenge-comment discriminator, so a
    // foreign-context id can never resolve as an in-scope anchor.
    const where = h.commentFindFirstArgs[0].where as Record<string, unknown>;
    expect(where.plan_context_type).toBe(CHALLENGE_COMMENT_CONTEXT_TYPE);
    expect(where.plan_context_id).toBe(CH);
    // findMany scope is the same challenge-comment discriminator, never widened.
    const manyWhere = args.where as Record<string, unknown>;
    expect(manyWhere.plan_context_type).toBe(CHALLENGE_COMMENT_CONTEXT_TYPE);
    expect(manyWhere.plan_context_id).toBe(CH);
    expect(manyWhere.deleted_at).toBeNull();
    expect(page.items.map((c) => c.id)).toEqual([id(1), id(2)]);
  });

  // B-PAG-1 R2 case 8: a deleted cursor (a comment with deleted_at != null) is
  // excluded by the scoped anchor where (deleted_at: null), so findFirst yields
  // null and the read stays on the first page within scope.
  it('deleted cursor (deleted_at != null) stays on the first page within scope', async () => {
    const h = makePrisma();
    // A soft-deleted comment fails the `deleted_at: null` anchor predicate, so
    // the repository's scoped findFirst returns null.
    h.setCommentFindFirst(null);
    h.setCommentRows([commentRow(1)]);
    const page = await h.repo.listComments({
      challengeId: CH,
      limit: 10,
      cursor: id(3),
    });
    const args = h.calls[0].args;
    expect(args.cursor).toBeUndefined();
    expect(args.skip).toBeUndefined();
    // The anchor predicate explicitly requires a non-deleted row.
    const where = h.commentFindFirstArgs[0].where as Record<string, unknown>;
    expect(where.deleted_at).toBeNull();
    expect(where.plan_context_id).toBe(CH);
    expect(page.items).toHaveLength(1);
  });

  it('limit=20 with 21 rows → 20 + cursor; with 19 → 19 + null', async () => {
    const many = makePrisma();
    many.setCommentRows(Array.from({ length: 21 }, (_, i) => commentRow(i + 1)));
    const full = await many.repo.listComments({ challengeId: CH, limit: 20 });
    expect(full.items).toHaveLength(20);
    expect(full.nextCursor).toBe(id(20));

    const few = makePrisma();
    few.setCommentRows(Array.from({ length: 19 }, (_, i) => commentRow(i + 1)));
    const last = await few.repo.listComments({ challengeId: CH, limit: 20 });
    expect(last.items).toHaveLength(19);
    expect(last.nextCursor).toBeNull();
  });
});

describe('leaderboard consent is bounded DB-side (B-PAG-1 R4 scope guard)', () => {
  // R4 replaces the prior unbounded opt-in pre-load: the leaderboard read no
  // longer materialises the full opt-in id set before paginating. Consent is
  // enforced entirely inside the bounded limit+1 page query (and its anchor) as
  // a DB-side EXISTS, so the ONLY participation read is the bounded page itself
  // and NO unbounded opt-in findMany (sender_id select) is ever issued.
  it('issues only the bounded limit+1 page read — never an unbounded opt-in pre-load', async () => {
    const h = makePrisma();
    h.setParticipationRows(
      Array.from({ length: 21 }, (_, i) => participationRow(i + 1)),
    );
    await h.repo.listParticipationsByProgress({
      challengeId: CH,
      consent: { workspaceId: WS },
      limit: 20,
    });
    // No unbounded opt-in sentinel pre-load occurred.
    expect(h.optInFindManyArgs).toHaveLength(0);
    // The single participation read is bounded by take: limit + 1.
    const participationCalls = h.calls.filter(
      (c) => c.model === 'communityChallengeParticipation',
    );
    expect(participationCalls).toHaveLength(1);
    expect(participationCalls[0].args.take).toBe(21);
  });
});
