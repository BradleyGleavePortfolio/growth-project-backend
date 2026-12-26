import './zb-set-ptm-owner';
import { PtmHeuristicService } from '../src/ptm/ptm-heuristic.service';
import { bucketize, type PtmSignalTypeT } from '../src/ptm/ptm.types';

// Heuristic v1 scoring engine tests. Pin the contract:
//
//   - An empty signal set returns risk=0 and a non-zero success score
//     in the upper half (no factors fired).
//   - A synthesized "high risk" pattern accumulates contributions until
//     the riskScore is clamped near 1.0; the firing factors are present
//     in the factors[] array with the brief's contribution magnitudes.
//   - Protective signals reduce risk and lift success.
//   - Weight-trend-aligned: a fat_loss user with three falling weigh-ins
//     gets the protective factor at -0.12.
//   - WEIGH-IN-FIX-BE: that factor reads the weigh-ins themselves, so it
//     follows a corrected, moved or removed one; never the stored signal.
//   - FIRST-NIGHT-ALERT-BE: a "no X in the last N days" factor counts only
//     once N days have passed since the client joined this coach, and the
//     finance factor only for a client who used the finance app before.

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-05-06T12:00:00.000Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * DAY_MS);

interface ClientSignalRow {
  user_id: string;
  signal_type: PtmSignalTypeT;
  value: number;
  recorded_at: Date;
}

interface UserRow {
  id: string;
  created_at: Date | null;
  coach_joined_at: Date | null;
}

interface UserProfileRow {
  user_id: string;
  goal_type: 'fat_loss' | 'muscle_gain' | 'maintenance' | 'performance' | null;
}

interface WeighInRow {
  id: string;
  user_id: string;
  /** The day, at midnight UTC, as Prisma reads a DATE column. */
  date: Date;
  logged_at: Date;
  weight_lbs: number;
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
/** A weigh-in for the day n days ago, logged on that day unless `logged` says otherwise. */
const weighIn = (user_id: string, back: number, weight_lbs: number, logged = back): WeighInRow => ({
  id: `w-${back}-${logged}-${weight_lbs}`,
  user_id,
  date: new Date(dayOf(daysAgo(back))),
  logged_at: daysAgo(logged),
  weight_lbs,
});

function buildPrisma(
  signals: ClientSignalRow[],
  profiles: UserProfileRow[] = [],
  // Every client is an old account unless a test says otherwise.
  userRow: (id: string) => UserRow | null = (id) => ({
    id,
    created_at: daysAgo(730),
    coach_joined_at: null,
  }),
  weighIns: WeighInRow[] = [],
) {
  const matchSince = (recordedAt: Date, gte: Date | undefined): boolean => {
    if (!gte) return true;
    return recordedAt >= gte;
  };

  const filterSignals = (where: {
    user_id?: string;
    signal_type?: PtmSignalTypeT;
    recorded_at?: { gte?: Date; lt?: Date };
    value?: { gte?: number };
  }): ClientSignalRow[] => {
    return signals.filter((s) => {
      if (where.user_id && s.user_id !== where.user_id) return false;
      if (where.signal_type && s.signal_type !== where.signal_type) return false;
      if (!matchSince(s.recorded_at, where.recorded_at?.gte)) return false;
      if (where.recorded_at?.lt && s.recorded_at >= where.recorded_at.lt) return false;
      if (where.value?.gte !== undefined && s.value < where.value.gte) {
        return false;
      }
      return true;
    });
  };

  const clientSignal = {
    count: jest.fn(async ({ where }: { where: any }) => filterSignals(where).length),
    findFirst: jest.fn(async ({ where, orderBy }: any) => {
      let rows = filterSignals(where);
      if (orderBy?.recorded_at === 'desc') {
        rows = [...rows].sort((a, b) => b.recorded_at.getTime() - a.recorded_at.getTime());
      }
      return rows[0] ?? null;
    }),
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      let rows = filterSignals(where);
      if (orderBy?.recorded_at === 'desc') {
        rows = [...rows].sort((a, b) => b.recorded_at.getTime() - a.recorded_at.getTime());
      }
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
  };

  const userProfile = {
    findUnique: jest.fn(async ({ where }: any) => {
      return profiles.find((p) => p.user_id === where.user_id) ?? null;
    }),
  };

  const user = {
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => userRow(where.id)),
  };

  const weightLog = {
    // As Postgres answers: the day column is compared by day, the rows come in
    // the order asked for (as stored when none is) and only the asked keys.
    findMany: jest.fn(async ({ where, orderBy = [], take, select }: any) => {
      const order = [orderBy].flat().map((o: object) => Object.entries(o)[0]);
      const rows = weighIns
        // Without an owner in the question Postgres answers with everybody's rows.
        .filter((w) => where.user_id === undefined || w.user_id === where.user_id)
        .filter((w) => !where.date?.gte || dayOf(w.date) >= dayOf(where.date.gte))
        .filter((w) => !where.date?.lte || dayOf(w.date) <= dayOf(where.date.lte))
        .sort((x: any, y: any) => {
          for (const [key, dir] of order) {
            if (+x[key] === +y[key] || x[key] === y[key]) continue;
            return x[key] < y[key] === (dir === 'asc') ? -1 : 1;
          }
          return 0;
        })
        .slice(0, take);
      return rows.map((w: any) =>
        select ? Object.fromEntries(Object.keys(select).map((key) => [key, w[key]])) : w,
      );
    }),
  };

  return { clientSignal, userProfile, user, weightLog };
}

describe('PtmHeuristicService', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  it('engaged-but-quiet user (recent signals across all gap factors): risk=0, success in [0.5, 1.0], factors=[]', async () => {
    // For an old account the gap-factor tier of the heuristic reads
    // absence-of-signal as risk: a literally empty set fires every "no X
    // in last N days" factor (0.73). The semantically-clean "no factors
    // fire" baseline is a user with one fresh signal in every gap-tracked
    // stream and below-threshold counts on the rest.
    const userId = 'u-baseline';
    const signals: ClientSignalRow[] = [
      { user_id: userId, signal_type: 'app_open', value: 1, recorded_at: daysAgo(0) },
      { user_id: userId, signal_type: 'coach_note_received', value: 1, recorded_at: daysAgo(8) },
      { user_id: userId, signal_type: 'weight_logged', value: -0.1, recorded_at: daysAgo(7) },
      { user_id: userId, signal_type: 'workout_logged', value: 100, recorded_at: daysAgo(8) },
      { user_id: userId, signal_type: 'meal_logged', value: 600, recorded_at: daysAgo(5) },
      // finance_eod: 3+ entries in last 7 days -> ratio >= 0.3, factor does not fire.
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(0) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(2) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(4) },
    ];
    const prisma: any = buildPrisma(signals);
    const svc = new PtmHeuristicService(prisma);
    const result = await svc.score(userId);
    expect(result.basis).toBe('heuristic_v1');
    expect(result.riskScore).toBe(0);
    expect(result.successScore).toBeGreaterThanOrEqual(0.5);
    expect(result.successScore).toBeLessThanOrEqual(1.0);
    expect(result.factors).toEqual([]);
  });

  it('genuinely empty signal set: gap factors fire, risk clamps high (documents the heuristic)', async () => {
    // An old account without any signal reads as high-risk via the
    // gap-tier factors. This is the heuristic's correct read of "we have
    // not observed this user at all" — and the test pins it so a future
    // engine tweak that silently swallows the gap factors does not
    // sneak through. The finance factor is not among them: nobody ever
    // saw this user in the finance app.
    const prisma: any = buildPrisma([]);
    const svc = new PtmHeuristicService(prisma);
    const result = await svc.score('u-empty');
    expect(result.basis).toBe('heuristic_v1');
    expect(result.riskScore).toBeCloseTo(0.73, 10);
    const keys = result.factors.map((f) => f.key);
    expect(keys).toContain('app_open_gap_7d');
    expect(keys).toContain('weight_skip_14d');
    expect(keys).not.toContain('finance_eod_skip_5plus');
  });

  it('synthesized high-risk pattern: risk approaches 0.9+, fires checkin_miss_3plus and app_open_gap_7d', async () => {
    const userId = 'u-risky';
    // 3+ checkin_miss in last 14 days; no app_open ever; no coach note;
    // no weight_logged; consistency_low recent; no workouts; no meals;
    // the last finance_eod entry was 20 days ago (=> ratio 0 => fires).
    const signals: ClientSignalRow[] = [
      { user_id: userId, signal_type: 'checkin_miss', value: 1, recorded_at: daysAgo(1) },
      { user_id: userId, signal_type: 'checkin_miss', value: 1, recorded_at: daysAgo(5) },
      { user_id: userId, signal_type: 'checkin_miss', value: 1, recorded_at: daysAgo(10) },
      { user_id: userId, signal_type: 'consistency_low', value: 0.3, recorded_at: daysAgo(2) },
      { user_id: userId, signal_type: 'streak_dropped', value: 0.6, recorded_at: daysAgo(2) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(20) },
    ];
    const prisma: any = buildPrisma(signals);
    const svc = new PtmHeuristicService(prisma);
    const result = await svc.score(userId);
    expect(result.basis).toBe('heuristic_v1');
    expect(result.riskScore).toBeGreaterThanOrEqual(0.9);
    const keys = result.factors.map((f) => f.key);
    expect(keys).toContain('checkin_miss_3plus');
    expect(keys).toContain('app_open_gap_7d');
    expect(keys).toContain('coach_note_gap_10d');
    expect(keys).toContain('weight_skip_14d');
    expect(keys).toContain('streak_dropped_recent');
    expect(keys).toContain('consistency_low_recent');
    expect(keys).toContain('workout_skip_10d');
    expect(keys).toContain('meal_skip_7d');
    expect(keys).toContain('finance_eod_skip_5plus');
  });

  it('protective signals reduce risk and lift success', async () => {
    const userId = 'u-protected';
    // Recent app_open and workout — no high-risk factors fire. Plus
    // checkin_streak >= 7, finance_milestone, coach_note, workout in
    // last 3 days. risk should be 0 (negative contributions clamp to 0)
    // and success should be > 0.5.
    const signals: ClientSignalRow[] = [
      { user_id: userId, signal_type: 'app_open', value: 1, recorded_at: daysAgo(0) },
      { user_id: userId, signal_type: 'coach_note_received', value: 1, recorded_at: daysAgo(1) },
      { user_id: userId, signal_type: 'workout_logged', value: 100, recorded_at: daysAgo(1) },
      { user_id: userId, signal_type: 'meal_logged', value: 600, recorded_at: daysAgo(0) },
      { user_id: userId, signal_type: 'weight_logged', value: -0.5, recorded_at: daysAgo(2) },
      { user_id: userId, signal_type: 'checkin_streak', value: 10, recorded_at: daysAgo(1) },
      { user_id: userId, signal_type: 'finance_milestone', value: 1, recorded_at: daysAgo(3) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(0) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(1) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(2) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(3) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(4) },
      { user_id: userId, signal_type: 'finance_eod', value: 1, recorded_at: daysAgo(5) },
    ];
    const prisma: any = buildPrisma(signals);
    const svc = new PtmHeuristicService(prisma);
    const result = await svc.score(userId);
    expect(result.riskScore).toBe(0);
    expect(result.successScore).toBeGreaterThan(0.5);
    const keys = result.factors.map((f) => f.key);
    expect(keys).toContain('checkin_streak_7plus');
    expect(keys).toContain('finance_milestone_recent');
    expect(keys).toContain('coach_note_recent');
    expect(keys).toContain('workout_recent');
    // High-risk factors must NOT fire.
    expect(keys).not.toContain('app_open_gap_7d');
    expect(keys).not.toContain('coach_note_gap_10d');
    expect(keys).not.toContain('weight_skip_14d');
  });

  it('weight_trend_aligned: fat_loss user with 3 negative-delta logs gets -0.12', async () => {
    const userId = 'u-cutting';
    // Down 0.5, 0.3 and 0.4 lb, each against the weigh-in before it.
    const weighIns = [
      weighIn(userId, 20, 182),
      weighIn(userId, 9, 181.5),
      weighIn(userId, 5, 181.2),
      weighIn(userId, 1, 180.8),
    ];
    const signals: ClientSignalRow[] = [
      // Recent app_open so the heuristic does not fire weight_skip_14d.
      { user_id: userId, signal_type: 'app_open', value: 1, recorded_at: daysAgo(0) },
    ];
    const profile: UserProfileRow = { user_id: userId, goal_type: 'fat_loss' };
    const prisma: any = buildPrisma(signals, [profile], undefined, weighIns);
    const svc = new PtmHeuristicService(prisma);
    const result = await svc.score(userId);
    const aligned = result.factors.find((f) => f.key === 'weight_trend_aligned');
    expect(aligned).toBeDefined();
    expect(aligned!.contribution).toBe(-0.12);
    expect(aligned!.observed).toBeCloseTo(-0.4, 10);
  });

  it('weight_trend_aligned: skipped if profile missing or fewer than 2 logs', async () => {
    const userId = 'u-no-profile';
    const signals: ClientSignalRow[] = [
      { user_id: userId, signal_type: 'app_open', value: 1, recorded_at: daysAgo(0) },
    ];
    const three = [weighIn(userId, 9, 182), weighIn(userId, 5, 181), weighIn(userId, 1, 180)];
    const profile: UserProfileRow = { user_id: userId, goal_type: 'fat_loss' };
    for (const [profiles, weighIns] of [
      [[], three],
      [[{ ...profile, goal_type: null }], three],
      [[profile], three.slice(2)],
      [[profile], []],
    ] as Array<[UserProfileRow[], WeighInRow[]]>) {
      const prisma: any = buildPrisma(signals, profiles, undefined, weighIns);
      const result = await new PtmHeuristicService(prisma).score(userId);
      expect(result.factors.find((f) => f.key === 'weight_trend_aligned')).toBeUndefined();
    }
  });

  // Maya is a client of coach Kim and wants to lose fat.
  describe('WEIGH-IN-FIX-BE: the weight trend reads the weigh-ins', () => {
    const MAYA = 'maya';
    type Goal = NonNullable<UserProfileRow['goal_type']>;

    async function trendOf(
      weighIns: WeighInRow[],
      { goal = 'fat_loss' as Goal, signalled = [] as number[] } = {},
    ) {
      const signals = signalled.map((value, i) => ({
        user_id: MAYA,
        signal_type: 'weight_logged' as const,
        value,
        recorded_at: daysAgo(i),
      }));
      const prisma: any = buildPrisma(
        signals,
        [{ user_id: MAYA, goal_type: goal }],
        undefined,
        weighIns,
      );
      const { factors } = await new PtmHeuristicService(prisma).score(MAYA);
      return { prisma, factor: factors.find((f) => f.key === 'weight_trend_aligned') };
    }

    // The signals tell the story of the mistake; the rows are what she left.
    it.each<[string, number[], WeighInRow[]]>([
      [
        'a wrong number mended',
        [-0.4, 99.6, 0],
        [weighIn(MAYA, 5, 186.8), weighIn(MAYA, 2, 186.4), weighIn(MAYA, 1, 186)],
      ],
      [
        'a wrong weigh-in removed',
        [-1700, 1700, 0],
        [weighIn(MAYA, 5, 186.8), weighIn(MAYA, 1, 186)],
      ],
      [
        'a weigh-in moved to its day',
        [1.2, -0.8, 0],
        [weighIn(MAYA, 6, 187.2, 0), weighIn(MAYA, 5, 186.8), weighIn(MAYA, 1, 186)],
      ],
    ])('point 5: %s leaves the factor of a client who never made it', async (_l, wrong, left) => {
      const mended = await trendOf(left, { signalled: wrong });
      const never = await trendOf(left);
      expect(mended.factor).toEqual(never.factor);
      expect(mended.factor).toEqual({
        key: 'weight_trend_aligned',
        label: 'Weight trending toward goal (3+ logs)',
        contribution: -0.12,
        observed: expect.any(Number),
      });
    });

    it('point 5: the newest three by date, then logged_at, then id, each against the one before it', async () => {
      const day2 = (id: string, logged: number, lbs: number) => ({
        ...weighIn(MAYA, 2, lbs, logged),
        id,
      });
      // In order: 200, 190 | 188, 187, 183. The moved one (190) was logged last of all.
      const rows = [
        day2('a', 1, 187),
        weighIn(MAYA, 4, 190, 0),
        day2('z', 2, 188),
        day2('b', 1, 183),
        weighIn(MAYA, 12, 200),
      ];
      const { factor } = await trendOf(rows);
      expect(factor?.observed).toBeCloseTo((-4 - 1 - 2) / 3, 10);
    });

    it('point 5: the one before counts however old it is, and the first ever counts 0', async () => {
      const two = [weighIn(MAYA, 3, 181), weighIn(MAYA, 1, 180)];
      expect((await trendOf(two)).factor?.observed).toBeCloseTo(-0.5, 10);
      expect((await trendOf([weighIn(MAYA, 90, 190), ...two])).factor?.observed).toBeCloseTo(
        -5,
        10,
      );
    });

    it('point 5: the last 14 days count, by day; an older or a future one alone does not', async () => {
      const today = weighIn(MAYA, 0, 180);
      expect((await trendOf([weighIn(MAYA, 14, 182), today])).factor?.observed).toBeCloseTo(-1, 10);
      expect((await trendOf([weighIn(MAYA, 15, 182), today])).factor).toBeUndefined();
      expect((await trendOf([today, weighIn(MAYA, -30, 170)])).factor).toBeUndefined();
    });

    it.each<[Goal, number, boolean]>([
      ['fat_loss', -0.1, true],
      ['fat_loss', 0, false],
      ['fat_loss', 0.1, false],
      ['muscle_gain', 0.1, true],
      ['muscle_gain', 0, false],
      ['performance', 0.1, true],
      ['performance', -0.1, false],
      ['maintenance', -0.25, true],
      ['maintenance', 0.25, true],
      ['maintenance', 0.5, false],
      ['maintenance', -0.5, false],
    ])('point 5: the goal rules stand: %s with %d lb is %s', async (goal, step, fires) => {
      const rows = [20, 9, 5, 1].map((back, i) => weighIn(MAYA, back, 180 + i * step));
      expect((await trendOf(rows, { goal })).factor !== undefined).toBe(fires);
    });

    it("point 5: another client's weigh-ins are never read, and it stays one query", async () => {
      const others = [weighIn('ben', 5, 200), weighIn('ben', 3, 195), weighIn('ben', 1, 190)];
      const { factor, prisma } = await trendOf([...others, weighIn(MAYA, 1, 180)]);
      expect(factor).toBeUndefined();
      expect(prisma.weightLog.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.clientSignal.findMany).not.toHaveBeenCalled();
    });

    it('point 6: a client who logged lately has logged lately, whatever became of the row', async () => {
      const prisma: any = buildPrisma([
        { user_id: MAYA, signal_type: 'weight_logged', value: 0, recorded_at: daysAgo(1) },
      ]);
      const { factors } = await new PtmHeuristicService(prisma).score(MAYA);
      expect(factors.map((f) => f.key)).not.toContain('weight_skip_14d');
    });
  });

  // Ana joins coach Kim; Ben has been a client for two years; Cleo uses the
  // finance app. Every score below comes from the real engine.
  describe('FIRST-NIGHT-ALERT-BE: a gap counts only once there was time for it', () => {
    const HOUR = 1 / 24;
    const APP = 'app_open_gap_7d';
    const NOTE = 'coach_note_gap_10d';
    const WEIGHT = 'weight_skip_14d';
    const WORKOUT = 'workout_skip_10d';
    const MEAL = 'meal_skip_7d';
    const FINANCE = 'finance_eod_skip_5plus';
    const FIVE = [APP, NOTE, WEIGHT, WORKOUT, MEAL];
    type Signal = [type: PtmSignalTypeT, daysBack: number, value?: number];
    type Dates = { created?: number; joined?: number };
    // The last app open, coach note, weight, workout and meal, all n days ago.
    const allFive = (n: number): Signal[] => [
      ['app_open', n],
      ['coach_note_received', n],
      ['weight_logged', n],
      ['workout_logged', n],
      ['meal_logged', n],
    ];

    // Scores one client: the account made `created` days ago, with this coach
    // for `joined` days (absent = the database holds null).
    async function scoreOf(dates: Dates | null, signals: Signal[]) {
      const ago = (n?: number) => (n === undefined ? null : daysAgo(n));
      const prisma: any = buildPrisma(
        signals.map(([signal_type, back, value = 1]) => ({
          user_id: 'client',
          signal_type,
          value,
          recorded_at: daysAgo(back),
        })),
        [],
        (id) => dates && { id, created_at: ago(dates.created), coach_joined_at: ago(dates.joined) },
      );
      const { riskScore, factors } = await new PtmHeuristicService(prisma).score('client');
      const observed = Object.fromEntries(factors.map((f) => [f.key, f.observed]));
      return { riskScore, colour: bucketize(riskScore), keys: factors.map((f) => f.key), observed };
    }

    it('Ana joined nine hours ago and opened the app once: green, no reason', async () => {
      const ana = await scoreOf({ created: 9 * HOUR, joined: 9 * HOUR }, [['app_open', 9 * HOUR]]);
      expect(ana).toMatchObject({ riskScore: 0, colour: 'green', keys: [] });
    });

    it('Ana joined nine hours ago and logged one meal: green, no reason', async () => {
      const ana = await scoreOf({ created: 9 * HOUR, joined: 9 * HOUR }, [
        ['app_open', 9 * HOUR],
        ['meal_logged', 8 * HOUR, 600],
      ]);
      expect(ana).toMatchObject({ riskScore: 0, colour: 'green', keys: [] });
    });

    it.each([
      [3, 0, 'green', []],
      [7 - HOUR, 0, 'green', []],
      [7, 0.33, 'amber', [APP, MEAL]],
      [10, 0.58, 'amber', [APP, NOTE, WORKOUT, MEAL]],
      [14 - HOUR, 0.58, 'amber', [APP, NOTE, WORKOUT, MEAL]],
      [14, 0.73, 'red', [APP, NOTE, WEIGHT, WORKOUT, MEAL]],
    ])(
      'Ana opened the app on day one and nothing since, day %d: %d, %s',
      async (day, risk, colour, keys) => {
        const ana = await scoreOf({ created: day, joined: day }, [['app_open', day]]);
        expect(ana.riskScore).toBeCloseTo(risk, 10);
        expect(ana.colour).toBe(colour);
        expect(ana.keys).toEqual(keys);
      },
    );

    it.each([
      [APP, 7],
      [NOTE, 10],
      [WEIGHT, 14],
      [WORKOUT, 10],
      [MEAL, 7],
    ])('%s waits until %d days after the start', async (key, days) => {
      const before = await scoreOf({ created: days - HOUR, joined: days - HOUR }, []);
      expect(before.keys).not.toContain(key);
      const after = await scoreOf({ created: days, joined: days }, []);
      expect(after.keys).toContain(key);
      // Never happened: no number of days is made up.
      expect(after.observed[key]).toBeUndefined();
    });

    it('Ben, two years a client, goes quiet: the same reasons on the same day, without the finance one', async () => {
      const twoYears = { created: 730, joined: 700 };
      expect(await scoreOf(twoYears, allFive(6))).toMatchObject({
        riskScore: 0,
        keys: ['coach_note_recent'],
      });
      expect((await scoreOf(twoYears, allFive(10))).keys).toEqual([APP, NOTE, WORKOUT, MEAL]);
      const ben = await scoreOf(twoYears, allFive(20));
      expect(ben.riskScore).toBeCloseTo(0.73, 10);
      expect(ben.colour).toBe('red');
      expect(ben.keys).toEqual(FIVE);
      expect(FIVE.map((key) => ben.observed[key])).toEqual([20, 20, 20, 20, 20]);
    });

    it('Ben moved to Kim yesterday: no gap from before the move counts, and 14 days later all five do', async () => {
      expect(await scoreOf({ created: 730, joined: 1 }, allFive(16))).toMatchObject({
        riskScore: 0,
        colour: 'green',
        keys: [],
      });
      const later = await scoreOf({ created: 730, joined: 14 }, allFive(29));
      expect(later.keys).toEqual(FIVE);
      expect(later.colour).toBe('red');
      expect(later.observed[APP]).toBe(29);
    });

    it('no coach_joined_at: the day the account was made is the start', async () => {
      expect((await scoreOf({ created: 9 * HOUR }, [])).keys).toEqual([]);
      expect((await scoreOf({ created: 730 }, [])).keys).toEqual(FIVE);
    });

    it('no user row, or a row without dates: the five gaps count as before', async () => {
      expect((await scoreOf(null, [])).keys).toEqual(FIVE);
      expect((await scoreOf({}, [])).keys).toEqual(FIVE);
      expect((await scoreOf(null, [['app_open', 1]])).keys).toEqual([NOTE, WEIGHT, WORKOUT, MEAL]);
    });

    it('three missed check-ins and a dropped streak in the first four days count from the day they happen', async () => {
      const four = { created: 4, joined: 4 };
      const misses = [3, 2, 1].map((n): Signal => ['checkin_miss', n]);
      const ana = await scoreOf(four, [['app_open', 4], ...misses]);
      expect(ana.riskScore).toBeCloseTo(0.2, 10);
      expect(ana.keys).toEqual(['checkin_miss_3plus']);
      const dropped = await scoreOf(four, [['app_open', 4], ...misses, ['streak_dropped', 0]]);
      expect(dropped.riskScore).toBeCloseTo(0.4, 10);
      expect(dropped.keys).toEqual(['checkin_miss_3plus', 'streak_dropped_recent']);
    });

    it.each([
      ['Cleo used the finance app and stopped 9 days ago', [9, 10, 11], true, 0],
      ['Cleo sent two entries this week and more before', [1, 5, 8, 9], true, 2],
      ['Cleo sends one every other day', [1, 3, 5, 8, 9], false, undefined],
      ['Cleo began with the finance app three days ago', [3], false, undefined],
      ['Ben never used the finance app', [], false, undefined],
    ])('%s', async (_name, entries, fires, observed) => {
      const finance = entries.map((n): Signal => ['finance_eod', n]);
      const client = await scoreOf({ created: 730, joined: 700 }, [...allFive(0), ...finance]);
      expect(client.keys.includes(FINANCE)).toBe(fires);
      expect(client.observed[FINANCE]).toBe(observed);
    });
  });
});
