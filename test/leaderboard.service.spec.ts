// Phase 7C — LeaderboardService unit tests.
//
// Pins:
//   1. Formula correctness — synthetic fixtures produce expected scores.
//   2. Opt-out exclusion — opted-out users never appear in the ranked list.
//   3. Coach-roster scoping — only members of the same coach roster appear.
//   4. Display name derivation — "{firstName} {lastInitial}." fallback from `name`.
//   5. Score clamping — raw values above the denominator cap at 1.0.
//   6. Kill switch — LEADERBOARD_ENABLED=off returns empty.
//   7. CHALLENGE-LIST-BE: blocked and banned people leave before the ranks; the change is since the last
//      nightly count; with the header the answer says how many share, and the board opens when a client shares.

import { UnprocessableEntityException } from '@nestjs/common';
import {
  LeaderboardService,
  LEADERBOARD_NAME_REJECTED,
} from '../src/leaderboard/leaderboard.service';
import { boardName } from '../src/leaderboard/board-name';
import { boardRowKey } from '../src/leaderboard/board-row-key';

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

// ─── Prisma fake ──────────────────────────────────────────────────────────────

interface FakeUser {
  id: string;
  name: string;
  coach_id: string | null;
  show_on_leaderboard: boolean;
  leaderboard_display_name: string | null;
  leaderboard_name_kept?: boolean;
  deleted_at: Date | null;
}

interface FakeSignal {
  id: string;
  user_id: string;
  signal_type: string;
  value: number | null;
  recorded_at: Date;
}

/** Who is in a block (blocker, blocked) and who is banned from the coach's community. */
interface Safety {
  blocks?: Array<[string, string]>;
  banned?: string[];
}

function buildPrisma(users: FakeUser[], signals: FakeSignal[], safety: Safety = {}) {
  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const u = users.find((x) => x.id === where.id) ?? null;
        if (!u || !select) return u;
        const result: any = {};
        for (const k of Object.keys(select)) result[k] = (u as any)[k];
        return result;
      }),
      findMany: jest.fn(async ({ where }: any) => {
        return users.filter((u) => {
          if (where?.coach_id && u.coach_id !== where.coach_id) return false;
          if (
            where?.show_on_leaderboard !== undefined &&
            u.show_on_leaderboard !== where.show_on_leaderboard
          )
            return false;
          if (where?.deleted_at?.equals !== undefined && u.deleted_at !== null) return false;
          if (where?.deleted_at === null && u.deleted_at !== null) return false;
          return true;
        });
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const u = users.find((x) => x.id === where.id);
        if (!u) throw new Error('not found');
        Object.assign(u, data);
        return u;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = users.filter((u) =>
          Object.entries(where).every(([key, value]) => ((u as any)[key] ?? false) === value),
        );
        for (const u of hit) Object.assign(u, data);
        return { count: hit.length };
      }),
    },
    userBlock: {
      findMany: jest.fn(async ({ where }: any) =>
        (safety.blocks ?? [])
          .filter(([by, of]) =>
            where.OR.some(
              (w: any) =>
                (w.blocker_id === by && w.blocked_id.in.includes(of)) ||
                (w.blocked_id === of && w.blocker_id.in?.includes(by)),
            ),
          )
          .map(([blocker_id, blocked_id]) => ({ blocker_id, blocked_id })),
      ),
    },
    communityWorkspace: { findFirst: jest.fn(async () => ({ id: 'community-1' })) },
    communityMembership: { findMany: jest.fn(async () => []) },
    communityWorkspaceBan: {
      findMany: jest.fn(async ({ where }: any) =>
        (safety.banned ?? [])
          .filter((id) => where.user_id.in.includes(id) && where.lifted_at === null)
          .map((user_id) => ({ user_id })),
      ),
    },
    clientSignal: {
      findFirst: jest.fn(async ({ where }: any) => {
        const matches = signals.filter(
          (s) => s.user_id === where.user_id && s.signal_type === where.signal_type,
        );
        if (!matches.length) return null;
        // Sort descending by recorded_at
        matches.sort((a, b) => b.recorded_at.getTime() - a.recorded_at.getTime());
        return matches[0];
      }),
      count: jest.fn(async ({ where }: any) => {
        return signals.filter((s) => {
          if (s.user_id !== where.user_id) return false;
          if (s.signal_type !== where.signal_type) return false;
          if (where.recorded_at?.gte && s.recorded_at < where.recorded_at.gte) return false;
          return true;
        }).length;
      }),
    },
  };
  return prisma;
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const COACH_ID = 'coach-1';
/** What `userId` says on the rows of these people: the reader's own id, else the key of the row. */
const rowsFor = (reader: string, ids: string[]) =>
  ids.map((id) => (id === reader ? id : boardRowKey(reader, COACH_ID, id)));
const NOW = new Date();
const WITHIN_30 = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1_000);

// A requester who is opted in and has perfect activity.
// name = "Amara Osei" → derives "Amara O." when no custom display name set.
const USER_PERFECT: FakeUser = {
  id: 'u-perfect',
  name: 'Amara Osei',
  coach_id: COACH_ID,
  show_on_leaderboard: true,
  leaderboard_display_name: null,
  deleted_at: null,
};

// A peer who is opted in with partial activity and an explicit display name.
const USER_PARTIAL: FakeUser = {
  id: 'u-partial',
  name: 'James Webb',
  coach_id: COACH_ID,
  show_on_leaderboard: true,
  leaderboard_display_name: 'JW',
  deleted_at: null,
};

// A peer who is opted OUT — should never appear.
const USER_OPTED_OUT: FakeUser = {
  id: 'u-opted-out',
  name: 'Hidden User',
  coach_id: COACH_ID,
  show_on_leaderboard: false,
  leaderboard_display_name: null,
  deleted_at: null,
};

// A user on a DIFFERENT coach — should never appear.
const USER_OTHER_COACH: FakeUser = {
  id: 'u-other',
  name: 'Other Person',
  coach_id: 'coach-9',
  show_on_leaderboard: true,
  leaderboard_display_name: null,
  deleted_at: null,
};

function buildPerfectSignals(userId: string): FakeSignal[] {
  // 30 checkin_streak signals + streak value 30, 12 workouts, 90 meals, 10 messages
  const sigs: FakeSignal[] = [];
  for (let i = 0; i < 30; i++) {
    sigs.push({
      id: `ci-${userId}-${i}`,
      user_id: userId,
      signal_type: 'checkin_streak',
      value: 30,
      recorded_at: WITHIN_30(i),
    });
  }
  for (let i = 0; i < 12; i++) {
    sigs.push({
      id: `wo-${userId}-${i}`,
      user_id: userId,
      signal_type: 'workout_logged',
      value: null,
      recorded_at: WITHIN_30(i),
    });
  }
  for (let i = 0; i < 90; i++) {
    sigs.push({
      id: `ml-${userId}-${i}`,
      user_id: userId,
      signal_type: 'meal_logged',
      value: null,
      recorded_at: WITHIN_30(i % 30),
    });
  }
  for (let i = 0; i < 10; i++) {
    sigs.push({
      id: `ms-${userId}-${i}`,
      user_id: userId,
      signal_type: 'message_sent',
      value: null,
      recorded_at: WITHIN_30(i),
    });
  }
  return sigs;
}

function buildPartialSignals(userId: string): FakeSignal[] {
  // Half of each target
  const sigs: FakeSignal[] = [];
  for (let i = 0; i < 15; i++) {
    sigs.push({
      id: `ci-${userId}-${i}`,
      user_id: userId,
      signal_type: 'checkin_streak',
      value: 15,
      recorded_at: WITHIN_30(i),
    });
  }
  for (let i = 0; i < 6; i++) {
    sigs.push({
      id: `wo-${userId}-${i}`,
      user_id: userId,
      signal_type: 'workout_logged',
      value: null,
      recorded_at: WITHIN_30(i),
    });
  }
  for (let i = 0; i < 45; i++) {
    sigs.push({
      id: `ml-${userId}-${i}`,
      user_id: userId,
      signal_type: 'meal_logged',
      value: null,
      recorded_at: WITHIN_30(i % 30),
    });
  }
  for (let i = 0; i < 5; i++) {
    sigs.push({
      id: `ms-${userId}-${i}`,
      user_id: userId,
      signal_type: 'message_sent',
      value: null,
      recorded_at: WITHIN_30(i),
    });
  }
  return sigs;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('LeaderboardService', () => {
  afterEach(() => {
    delete process.env.LEADERBOARD_ENABLED;
  });

  describe('computeScore', () => {
    it('returns 100 for a user with perfect 30-day activity', async () => {
      const signals = buildPerfectSignals(USER_PERFECT.id);
      const svc = new LeaderboardService(buildPrisma([USER_PERFECT], signals) as any);
      const score = await svc.computeScore(USER_PERFECT.id);
      expect(score).toBe(100);
    });

    it('returns ~50 for a user with exactly half of each target met', async () => {
      const signals = buildPartialSignals(USER_PARTIAL.id);
      const svc = new LeaderboardService(buildPrisma([USER_PARTIAL], signals) as any);
      const score = await svc.computeScore(USER_PARTIAL.id);
      // 0.5 * 100 = 50
      expect(score).toBe(50);
    });

    it('returns 0 for a user with no activity', async () => {
      const svc = new LeaderboardService(buildPrisma([USER_PERFECT], []) as any);
      const score = await svc.computeScore(USER_PERFECT.id);
      expect(score).toBe(0);
    });

    it('caps components at 1.0 — over-activity does not exceed 100', async () => {
      // 60 check-ins (double the 30 target)
      const signals: FakeSignal[] = [];
      for (let i = 0; i < 60; i++) {
        signals.push({
          id: `ci-${i}`,
          user_id: USER_PERFECT.id,
          signal_type: 'checkin_streak',
          value: 60,
          recorded_at: WITHIN_30(i % 30),
        });
      }
      // Fill everything else to max too
      for (let i = 0; i < 24; i++) {
        signals.push({
          id: `wo-${i}`,
          user_id: USER_PERFECT.id,
          signal_type: 'workout_logged',
          value: null,
          recorded_at: WITHIN_30(i % 30),
        });
      }
      for (let i = 0; i < 180; i++) {
        signals.push({
          id: `ml-${i}`,
          user_id: USER_PERFECT.id,
          signal_type: 'meal_logged',
          value: null,
          recorded_at: WITHIN_30(i % 30),
        });
      }
      for (let i = 0; i < 20; i++) {
        signals.push({
          id: `ms-${i}`,
          user_id: USER_PERFECT.id,
          signal_type: 'message_sent',
          value: null,
          recorded_at: WITHIN_30(i % 30),
        });
      }
      const svc = new LeaderboardService(buildPrisma([USER_PERFECT], signals) as any);
      const score = await svc.computeScore(USER_PERFECT.id);
      expect(score).toBe(100);
    });
  });

  describe('getLeaderboard', () => {
    it('excludes opted-out users from the ranked entries', async () => {
      const allUsers = [USER_PERFECT, USER_PARTIAL, USER_OPTED_OUT, USER_OTHER_COACH];
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(USER_PARTIAL.id),
      ];
      const svc = new LeaderboardService(buildPrisma(allUsers, allSignals) as any);
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      expect(entries.map((e) => e.userId)).toEqual(
        rowsFor(USER_PERFECT.id, [USER_PERFECT.id, USER_PARTIAL.id]),
      );
    });

    it('never includes users from a different coach roster', async () => {
      const allUsers = [USER_PERFECT, USER_PARTIAL, USER_OPTED_OUT, USER_OTHER_COACH];
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(USER_PARTIAL.id),
      ];
      const svc = new LeaderboardService(buildPrisma(allUsers, allSignals) as any);
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      expect(entries.map((e) => e.userId)).toEqual(
        rowsFor(USER_PERFECT.id, [USER_PERFECT.id, USER_PARTIAL.id]),
      );
    });

    it('ranks higher-scoring users above lower-scoring users', async () => {
      const allUsers = [USER_PERFECT, USER_PARTIAL];
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(USER_PARTIAL.id),
      ];
      const svc = new LeaderboardService(buildPrisma(allUsers, allSignals) as any);
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      const perfectEntry = entries.find((e) => e.userId === USER_PERFECT.id)!;
      const partialEntry = entries.find((e) => !e.isRequester)!;
      expect(perfectEntry.rank).toBeLessThan(partialEntry.rank);
      expect(perfectEntry.combinedScore).toBeGreaterThan(partialEntry.combinedScore);
    });

    it('returns empty entries when user has no coach', async () => {
      const noCoachUser: FakeUser = { ...USER_PERFECT, coach_id: null };
      const svc = new LeaderboardService(buildPrisma([noCoachUser], []) as any);
      const result = await svc.getLeaderboard(noCoachUser.id);
      expect(result.entries).toHaveLength(0);
      expect(result.selfRank).toBeNull();
    });

    it('returns empty entries when LEADERBOARD_ENABLED=off', async () => {
      process.env.LEADERBOARD_ENABLED = 'off';
      const svc = new LeaderboardService(buildPrisma([USER_PERFECT], []) as any);
      const result = await svc.getLeaderboard(USER_PERFECT.id);
      expect(result.entries).toHaveLength(0);
    });
  });

  // CHALLENGE-LIST-BE. A check-in with no streak is one point, so a person's points are their check-ins.
  describe('who is on the board, and since when it moved', () => {
    const person = (id: string, shares = true): FakeUser => ({
      ...USER_PERFECT,
      id,
      show_on_leaderboard: shares,
    });
    let n = 0;
    const points = (id: string, count: number): FakeSignal[] =>
      Array.from({ length: count }, () => ({
        id: `p-${(n += 1)}`,
        user_id: id,
        signal_type: 'checkin_streak',
        value: 0,
        recorded_at: new Date(),
      }));
    const world = () => [person('ann'), person('bo'), person('kim'), person('dee')];
    const signals = () => [
      ...points('ann', 9),
      ...points('bo', 7),
      ...points('kim', 5),
      ...points('dee', 3),
    ];
    const service = (users: FakeUser[], logged: FakeSignal[], safety: Safety = {}) =>
      new LeaderboardService(buildPrisma(users, logged, safety));
    const board = async (svc: LeaderboardService, id: string) =>
      (await svc.getLeaderboard(id)).entries.map((e) => [e.userId, e.rank]);
    const ranked = (reader: string, ids: string[]) =>
      rowsFor(reader, ids).map((key, i) => [key, i + 1]);

    it.each([
      ['kim blocked ann', [['kim', 'ann']]],
      ['ann blocked kim', [['ann', 'kim']]],
    ] as Array<[string, Array<[string, string]>]>)(
      '%s, and bo is banned: both are gone and the ranks have no hole',
      async (_name, blocks) => {
        const svc = service(world(), signals(), { blocks, banned: ['bo'] });
        expect(await board(svc, 'kim')).toEqual(ranked('kim', ['kim', 'dee']));
        // Dee is in no block: only the banned person is missing.
        expect(await board(svc, 'dee')).toEqual(ranked('dee', ['ann', 'kim', 'dee']));
      },
    );

    it('the change is since the last nightly count, not the one before it', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-26T06:00:00Z'), doNotFake: ['nextTick'] });
      try {
        const logged = points('kim', 4);
        const users = [person('kim')];
        const svc = service(users, logged);
        const change = async () => (await svc.getLeaderboard('kim')).entries[0].weekDelta;
        expect(await change()).toBeNull(); // no nightly count yet

        await svc.recomputeAll(); // 4
        expect(await change()).toBe(0);
        logged.push(...points('kim', 4));
        jest.setSystemTime(new Date('2026-12-27T06:00:00Z'));
        await svc.recomputeAll(); // 8
        logged.push(...points('kim', 2));
        jest.setSystemTime(new Date('2026-12-27T09:00:00Z'));
        expect(await change()).toBe(2); // 10 now

        users.push(person('new'));
        expect((await svc.getLeaderboard('kim')).entries.map((e) => e.weekDelta)).toEqual([
          2,
          null,
        ]);
        expect(
          (await service(users, logged).getLeaderboard('kim')).entries[0].weekDelta,
        ).toBeNull(); // a restart
      } finally {
        jest.useRealTimers();
      }
    });

    it('with the header the board opens when a client shares: else the number and no entries', async () => {
      const users = [...world(), person('zoe', false)];
      const svc = service(users, signals(), { blocks: [['zoe', 'ann']], banned: ['bo'] });

      const closed = await svc.getLeaderboard('zoe', true);
      expect(closed).toEqual({
        entries: [],
        selfRank: null,
        viewer: { is_opted_in: false, rank: null, score: 0 },
        sharing_count: 2,
      });
      const open = await svc.getLeaderboard('kim', true);
      expect(open.entries.map((e) => e.userId)).toEqual(rowsFor('kim', ['ann', 'kim', 'dee']));
      expect(open.sharing_count).toBe(3);

      // Without the header: the keys the store version reads.
      const today = await svc.getLeaderboard('zoe');
      expect(Object.keys(today)).toEqual(['entries', 'selfRank', 'viewer']);
      expect(today.entries.map((e) => e.userId)).toEqual(rowsFor('zoe', ['kim', 'dee']));
      expect(today.entries.map((e) => Object.keys(e))[0]).toEqual([
        'rank',
        'userId',
        'displayName',
        'combinedScore',
        'weekDelta',
        'isRequester',
      ]);
    });

    it('with the header and no board at all, the number is 0', async () => {
      const alone = { ...person('kim'), coach_id: null };
      expect(await service([alone], []).getLeaderboard('kim', true)).toMatchObject({
        entries: [],
        sharing_count: 0,
      });
      process.env.LEADERBOARD_ENABLED = 'off';
      expect(await service(world(), signals()).getLeaderboard('kim', true)).toMatchObject({
        entries: [],
        sharing_count: 0,
      });
    });
  });

  describe('setOptIn', () => {
    it('clears the score cache on opt-out', async () => {
      const user = { ...USER_PERFECT };
      const svc = new LeaderboardService(buildPrisma([user], buildPerfectSignals(user.id)) as any);
      // Prime the cache
      await svc.getCachedScore(user.id);
      expect((svc as any).scoreCache.has(user.id)).toBe(true);
      // Opt out
      await svc.setOptIn(user.id, false);
      expect((svc as any).scoreCache.has(user.id)).toBe(false);
    });

    it('persists custom displayName when opting in', async () => {
      const user = { ...USER_PERFECT };
      const prisma = buildPrisma([user], []);
      const svc = new LeaderboardService(prisma as any);
      await svc.setOptIn(user.id, true, 'Amara O.');
      expect(user).toMatchObject({
        show_on_leaderboard: true,
        leaderboard_display_name: 'Amara O.',
      });
    });

    // FWC-SAFE-128 U10: a chosen name is shown to every opted-in peer, so it
    // passes the same content filter as every community text write.
    it('refuses a display name the community content filter blocks (422) and writes nothing', async () => {
      const user = { ...USER_PERFECT };
      const prisma = buildPrisma([user], []);
      const svc = new LeaderboardService(prisma);
      const err = await rejection(svc.setOptIn(user.id, true, 'go die'));
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err as UnprocessableEntityException).getResponse()).toEqual(
        LEADERBOARD_NAME_REJECTED,
      );
      expect(LEADERBOARD_NAME_REJECTED).toEqual({
        error: 'content_rejected',
        code: 'community.content.rejected',
        message:
          'This display name was not saved because it appears to contain abusive or explicit language. Choose another name.',
      });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('opting out always works, whatever name is passed', async () => {
      const user = { ...USER_PARTIAL };
      const prisma = buildPrisma([user], []);
      const svc = new LeaderboardService(prisma);
      await svc.setOptIn(user.id, false, 'go die');
      expect(user).toEqual({
        ...USER_PARTIAL,
        show_on_leaderboard: false,
        leaderboard_display_name: null,
        leaderboard_name_kept: false,
      });
    });

    it('clears displayName on opt-out regardless of passed value', async () => {
      const user = { ...USER_PARTIAL };
      const prisma = buildPrisma([user], []);
      const svc = new LeaderboardService(prisma as any);
      await svc.setOptIn(user.id, false, 'ignored');
      expect(user.leaderboard_display_name).toBeNull();
    });

    it.each([
      ['kept from an earlier coach stays, also when it is sent again', true, 'JW'],
      ['chosen since is cleared', false, null],
    ])('a start without a name: one %s', async (_what, leaderboard_name_kept, name) => {
      const user = { ...USER_PARTIAL, leaderboard_name_kept };
      const svc = new LeaderboardService(buildPrisma([user], []));
      for (const sent of [undefined, '', ' ']) await svc.setOptIn(user.id, true, sent);
      expect(user).toMatchObject({ show_on_leaderboard: true, leaderboard_display_name: name });
      // A name chosen now is the person's own again: the next one without a name clears it.
      await svc.setOptIn(user.id, true, 'Jay');
      expect(user.leaderboard_display_name).toBe('Jay');
      await svc.setOptIn(user.id, true);
      expect(user.leaderboard_display_name).toBeNull();
    });
  });

  describe('display name derivation', () => {
    it('uses configured leaderboard_display_name when set', async () => {
      const allUsers = [USER_PERFECT, USER_PARTIAL]; // USER_PARTIAL has displayName='JW'
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(USER_PARTIAL.id),
      ];
      const svc = new LeaderboardService(buildPrisma(allUsers, allSignals) as any);
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      const partialEntry = entries.find((e) => !e.isRequester)!;
      expect(partialEntry.displayName).toBe('JW');
    });

    it('derives "{firstName} {lastInitial}." from the `name` field when no custom name set', async () => {
      // USER_PERFECT has name='Amara Osei', no custom display name
      // Service parses: parts[0]='Amara', parts[1]='Osei' → 'Amara O.'
      const allUsers = [USER_PERFECT, USER_PARTIAL];
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(USER_PARTIAL.id),
      ];
      const svc = new LeaderboardService(buildPrisma(allUsers, allSignals) as any);
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      const perfectEntry = entries.find((e) => e.userId === USER_PERFECT.id)!;
      expect(perfectEntry.displayName).toBe('Amara O.');
    });

    it('a stored display name the filter blocks reads "Member"', async () => {
      const saved = { ...USER_PARTIAL, leaderboard_display_name: 'kys' };
      const allSignals = [
        ...buildPerfectSignals(USER_PERFECT.id),
        ...buildPartialSignals(saved.id),
      ];
      const svc = new LeaderboardService(buildPrisma([USER_PERFECT, saved], allSignals));
      const { entries } = await svc.getLeaderboard(USER_PERFECT.id);
      expect(entries.find((e) => !e.isRequester)?.displayName).toBe('Member');
    });

    it.each([
      ['  JB ', 'Jordan Blake', 'JB'],
      [null, ' Jordan  van Blake ', 'Jordan B.'],
      [' ', 'Jordan', 'Jordan'],
      [null, ' ', 'Member'],
      // What is not a name counts as none.
      ['someone@example.test', 'Jordan Blake', 'Jordan B.'],
      [null, 'someone@example.test', 'Member'],
      ['someone@example.test', 'someone@example.test', 'Member'],
      ['JB @ home', 'Jordan Blake', 'JB @ home'],
    ])('the name of a row: chosen %p, saved %p', (leaderboard_display_name, name, shown) => {
      expect(boardName({ name, leaderboard_display_name })).toBe(shown);
    });
  });
});
