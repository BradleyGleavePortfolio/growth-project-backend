jest.mock('../src/ptm/ptm-heuristic.service', () => jest.requireActual('../src/ptm/ls-before.service'));
import { AdminPtmService } from '../src/admin/ptm/admin-ptm.service';
import { CoachAlertsService } from '../src/coach/coach-alerts.service';
import { ChurnInterventionService } from '../src/coach/command-center/churn-intervention.service';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import { CoachAlertEmitter } from '../src/notifications/emitters/coach-alert.emitter';
import { PtmHeuristicService } from '../src/ptm/ptm-heuristic.service';
import { PtmRecomputeService } from '../src/ptm/ptm-recompute.service';
import { PtmWeightedService } from '../src/ptm/ptm-weighted.service';
import { bucketize, type PtmFactor, type PtmSignalTypeT } from '../src/ptm/ptm.types';
import { fakeOf } from './ai-egress/ai-egress.fakes';

// FIRST-NIGHT-ALERT-BE: whole nights as the server runs them. The scoring
// engines, the recompute, the alert service and its sender are the real ones;
// only the tables and the push outbox are in memory. Coach Kim is told about a
// client only for things there was time to do.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KIM = 'coach-kim';
// Clients join at noon in Los Angeles; the run is at 04:00 UTC, nine hours later.
const TODAY = Date.parse('2026-05-06T19:00:00.000Z');
const nightAfter = (days: number): number => TODAY + 9 * HOUR + days * DAY;

type Signal = { type: PtmSignalTypeT; at: number };
interface Client {
  id: string;
  name: string;
  joined: number;
  created: number;
  signals: Signal[];
}
interface Prediction {
  id: string;
  user_id: string;
  risk_score: number;
  factors: PtmFactor[];
  computed_at: Date;
}
type SignalWhere = {
  user_id: string;
  signal_type: PtmSignalTypeT;
  recorded_at?: { gte?: Date; lt?: Date };
};

const client = (name: string, joined: number, signals: Signal[], created = joined): Client => ({
  id: name.toLowerCase(),
  name,
  joined,
  created,
  signals,
});
/** Opened the app once and did nothing else. */
const openedOnce = (at: number): Signal[] => [{ type: 'app_open', at }];
/** Every day the app and a meal, every 2nd a workout, every 3rd a weight, every 5th a coach note. */
const busy = (from: number, until: number): Signal[] => {
  const out: Signal[] = [];
  for (let day = 0, at = from; at <= until; day += 1, at += DAY) {
    out.push({ type: 'app_open', at }, { type: 'meal_logged', at });
    if (day % 2 === 0) out.push({ type: 'workout_logged', at });
    if (day % 3 === 0) out.push({ type: 'weight_logged', at });
    if (day % 5 === 0) out.push({ type: 'coach_note_received', at });
  }
  return out;
};

function server(clients: Client[], stored: Prediction[] = []) {
  const byId = new Map(clients.map((c) => [c.id, c]));
  const predictions = [...stored];
  const alerts: Array<Record<string, unknown> & { client_id: string; message: string }> = [];
  // What a query sees: this client's signals of this type, never one from the future.
  const seen = ({ user_id, signal_type, recorded_at }: SignalWhere) =>
    (byId.get(user_id)?.signals ?? [])
      .filter((s) => s.type === signal_type && s.at <= Date.now())
      .filter((s) => !recorded_at?.gte || s.at >= recorded_at.gte.getTime())
      .filter((s) => !recorded_at?.lt || s.at < recorded_at.lt.getTime())
      .sort((a, b) => b.at - a.at)
      .map((s) => ({ value: 1, recorded_at: new Date(s.at) }));
  const last = (id: string) =>
    Math.max(...(byId.get(id)?.signals ?? []).map((s) => s.at).filter((at) => at <= Date.now()));
  const latest = (id: string) => predictions.filter((p) => p.user_id === id).pop() ?? null;

  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const c = byId.get(where.id);
        return c
          ? {
              id: c.id,
              name: c.name,
              coach_id: KIM,
              created_at: new Date(c.created),
              coach_joined_at: new Date(c.joined),
            }
          : null;
      },
      findMany: async () => clients.map(({ id, name }) => ({ id, name })),
    },
    userProfile: { findUnique: async () => null },
    userBlock: { findMany: async () => [] },
    clientOutcome: { count: async () => 0 },
    clientSignal: {
      // The night's list: everybody with a signal in the last 30 days.
      findMany: async ({ where }: { where: { recorded_at: { gte: Date } } }) =>
        clients
          .filter((c) => last(c.id) >= where.recorded_at.gte.getTime())
          .map((c) => ({ user_id: c.id })),
      findFirst: async ({ where }: { where: SignalWhere }) => seen(where)[0] ?? null,
      count: async ({ where }: { where: SignalWhere }) => seen(where).length,
    },
    ptmPrediction: {
      findFirst: async ({ where }: { where: { user_id: string } }) => latest(where.user_id),
      create: async ({ data }: { data: Omit<Prediction, 'id' | 'computed_at'> }) => {
        const row = { ...data, id: `p-${predictions.length}`, computed_at: new Date() };
        predictions.push(row);
        return row;
      },
      groupBy: async ({ where }: { where: { user_id: { in: string[] } } }) =>
        where.user_id.in.flatMap((user_id) => {
          const row = latest(user_id);
          return row ? [{ user_id, _max: { computed_at: row.computed_at } }] : [];
        }),
      findMany: async ({ where }: { where: { OR: Array<{ user_id: string }> } }) =>
        where.OR.map(({ user_id }) => ({
          ...latest(user_id),
          user: {
            id: user_id,
            name: byId.get(user_id)?.name,
            email: `${user_id}@example.com`,
            role: 'student',
            ptm_outcomes_target: [],
            ptm_signals: [{ recorded_at: new Date(last(user_id)) }],
          },
        })),
    },
    coachAlert: {
      findFirst: async () => null,
      findMany: async () => [],
      create: async ({ data }: { data: { client_id: string; message: string } }) => {
        const row = { ...data, id: `a-${alerts.length}`, created_at: new Date() };
        alerts.push(row);
        return row;
      },
    },
  };
  const inbox = jest.fn(async (_row: object) => ({ id: 'n-1' }));
  const push = jest.fn(async (_push: object) => ({ id: 'o-1' }));
  const recompute = new PtmRecomputeService(
    fakeOf(prisma),
    new PtmHeuristicService(fakeOf(prisma)),
    new PtmWeightedService(fakeOf(prisma)),
    new CoachAlertsService(
      fakeOf(prisma),
      new CoachAlertEmitter(fakeOf({ createNotification: inbox, sendPush: push })),
    ),
  );
  const board = new AdminPtmService(fakeOf(prisma), fakeOf({}), fakeOf({}), recompute);

  return {
    alerts,
    inbox,
    push,
    latest,
    /** The newest stored score with its colour, as "33% amber". */
    score: (id: string) => {
      const risk = latest(id)?.risk_score ?? NaN;
      return `${Math.round(risk * 100)}% ${bucketize(risk)}`;
    },
    /** The nightly run, `days` nights after tonight. */
    night: async (days = 0) => {
      jest.setSystemTime(nightAfter(days));
      expect((await recompute.recomputeBatch()).errors).toBe(0);
    },
    // No ConsentService wired: every label the engine wrote is shown, finance too.
    atRiskPage: () =>
      new CommandCenterService(fakeOf(prisma), board, fakeOf({})).getAtRisk(KIM, {}),
    reachOuts: () =>
      new ChurnInterventionService(
        fakeOf(prisma),
        fakeOf({}),
        fakeOf({}),
        fakeOf({}),
      ).getChurnAtRisk(KIM, {}),
  };
}

const GAPS = {
  app: 'No app open in last 7 days',
  note: 'No coach note received in last 10 days',
  weight: 'No weight logged in last 14 days',
  workout: 'No workout logged in last 10 days',
  meal: 'No meal logged in last 7 days',
};

describe('FIRST-NIGHT-ALERT-BE: what coach Kim hears in the night', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(TODAY);
  });
  afterEach(() => jest.useRealTimers());

  it('the first night: one opened the app once, one logged a meal: no alert, no inbox row, no push', async () => {
    const kim = server([
      client('Ana', TODAY, openedOnce(TODAY)),
      client('Dev', TODAY, [...openedOnce(TODAY), { type: 'meal_logged', at: TODAY + HOUR }]),
    ]);
    await kim.night();
    expect(kim.alerts).toEqual([]);
    expect(kim.inbox).not.toHaveBeenCalled();
    expect(kim.push).not.toHaveBeenCalled();
    expect(kim.latest('ana')).toMatchObject({ risk_score: 0, factors: [] });
    expect(kim.latest('dev')).toMatchObject({ risk_score: 0, factors: [] });
  });

  it('a client of two years who went silent: one alert and one push, and none the night after', async () => {
    const ben = client('Ben', TODAY - 730 * DAY, busy(TODAY - 60 * DAY, TODAY - 20 * DAY));
    const kim = server([ben]);
    await kim.night();
    await kim.night(1);
    expect(kim.alerts).toEqual([
      expect.objectContaining({
        coach_id: KIM,
        client_id: 'ben',
        alert_type: 'risk_red_transition',
        severity: 'critical',
        message: 'Ben crossed into the red risk band (73%).',
      }),
    ]);
    expect(kim.inbox).toHaveBeenCalledTimes(1);
    expect(kim.push).toHaveBeenCalledTimes(1);
  });

  it('Ana does nothing after day one: amber on day 7 and day 10, red on day 14 with one alert', async () => {
    const kim = server([client('Ana', TODAY, openedOnce(TODAY))]);
    const days: Record<string, number[]> = {};
    for (let day = 0; day <= 20; day += 1) {
      await kim.night(day);
      (days[kim.score('ana')] ??= []).push(day);
      expect(kim.alerts).toHaveLength(day < 14 ? 0 : 1);
    }
    expect(days).toEqual({
      '0% green': [0, 1, 2, 3, 4, 5, 6],
      '33% amber': [7, 8, 9],
      '58% amber': [10, 11, 12, 13],
      '73% red': [14, 15, 16, 17, 18, 19, 20],
    });
    expect(kim.latest('ana')?.factors.map((f) => f.label)).toEqual(Object.values(GAPS));
    expect(kim.push).toHaveBeenCalledTimes(1);
  });

  it('Ben moves to Kim after two quiet weeks: Kim is told on day 14 with Kim, not before', async () => {
    // The old coach had already been told: the stored row is red.
    const old = { id: 'p-old', user_id: 'ben', risk_score: 0.73, factors: [] };
    const ben = client(
      'Ben',
      TODAY,
      [...busy(TODAY - 60 * DAY, TODAY - 16 * DAY), ...openedOnce(TODAY)],
      TODAY - 730 * DAY,
    );
    const kim = server([ben], [{ ...old, computed_at: new Date(TODAY - DAY) }]);
    const toldOn: number[] = [];
    for (let day = 0; day <= 16; day += 1) {
      await kim.night(day);
      if (kim.alerts.length > toldOn.length) toldOn.push(day);
      if (day < 7) expect(kim.latest('ben')).toMatchObject({ risk_score: 0, factors: [] });
    }
    expect(toldOn).toEqual([14]);
  });

  it('forty-five clients join in one week: only the two who go quiet are named, on their day 14', async () => {
    // Everybody opens the app on the day of joining and begins the day after.
    const quiet = new Map([
      [3, 'Fay'],
      [12, 'Gus'],
    ]);
    const clients = Array.from({ length: 45 }, (_, i) => {
      const joined = TODAY + (i % 7) * DAY;
      const name = quiet.get(i);
      return name
        ? client(name, joined, openedOnce(joined))
        : client(`Client${i}`, joined, [
            ...openedOnce(joined),
            ...busy(joined + DAY, joined + 40 * DAY),
          ]);
    });
    const kim = server(clients);
    const told: string[] = [];
    for (let day = 0; day <= 24; day += 1) {
      await kim.night(day);
      for (const a of kim.alerts.slice(told.length)) told.push(`${a.client_id} on night ${day}`);
    }
    // Fay joined on day 3 of the week, Gus on day 5.
    expect(told).toEqual(['fay on night 17', 'gus on night 19']);
    expect(kim.push).toHaveBeenCalledTimes(2);
  });

  it('the At risk page and the reach-outs show the same true reasons after the next night', async () => {
    // Dev joined three days ago and logs meals; last night's row still has the untrue reasons.
    const meals = [0, 1, 2, 3].map((n): Signal => ({ type: 'meal_logged', at: TODAY - n * DAY }));
    const untrue: PtmFactor = { key: 'weight_skip_14d', label: GAPS.weight, contribution: 0.15 };
    const kim = server(
      [
        client('Ana', TODAY, openedOnce(TODAY)),
        client('Dev', TODAY - 3 * DAY, [...openedOnce(TODAY - 3 * DAY), ...meals]),
        client('Ben', TODAY - 730 * DAY, busy(TODAY - 60 * DAY, TODAY - 20 * DAY)),
      ],
      [
        {
          id: 'p-old',
          user_id: 'dev',
          risk_score: 0.52,
          factors: [untrue],
          computed_at: new Date(TODAY - 15 * HOUR),
        },
      ],
    );
    await kim.night();
    const page = await kim.atRiskPage();
    expect(page.items.map((i) => [i.display_name, i.bucket, i.top_factor])).toEqual([
      ['Ben', 'red', GAPS.app],
    ]);
    const reach = await kim.reachOuts();
    expect(
      reach.items.map((i) => [i.display_name, i.bucket, i.risk_signals.map((s) => s.label)]),
    ).toEqual([['Ben', 'red', [GAPS.app, GAPS.note, GAPS.weight]]]);
  });

  it('ten clients of Kim on one night: score, colour, alert and every reason', async () => {
    const ago = (n: number) => TODAY - n * DAY;
    const finance = [20, 21, 22].map((n): Signal => ({ type: 'finance_eod', at: ago(n) }));
    const twoYears = 730;
    const clients = [
      client('Ana, joined today, opened the app once', TODAY, openedOnce(TODAY)),
      client('Dev, joined today, logged one meal', TODAY, [
        ...openedOnce(TODAY),
        { type: 'meal_logged', at: TODAY },
      ]),
      client('Eli, three days, busy', ago(3), busy(ago(3), TODAY)),
      client('Fay, three days, silent', ago(3), openedOnce(ago(3))),
      client('Gus, day 8, silent', ago(8), openedOnce(ago(8))),
      client('Hana, day 12, busy', ago(12), busy(ago(12), TODAY)),
      client('Ines, day 12, silent', ago(12), openedOnce(ago(12))),
      client('Jon, day 20, silent', ago(20), openedOnce(ago(20))),
      client('Ben, two years, silent', ago(twoYears), busy(ago(60), ago(20))),
      client('Cleo, two years, busy, stopped the finance app', ago(twoYears), [
        ...busy(ago(60), TODAY),
        ...finance,
      ]),
    ];
    const kim = server(clients);
    await kim.night();
    const table = clients.map(({ id, name }) => [
      name,
      [
        kim.score(id),
        kim.alerts.some((a) => a.client_id === id) ? 'alert' : 'no alert',
        ...(kim.latest(id)?.factors ?? []).filter((f) => f.contribution > 0).map((f) => f.label),
      ],
    ]);
    expect(Object.fromEntries(table)).toEqual({
      'Ana, joined today, opened the app once': ['0% green', 'no alert'],
      'Dev, joined today, logged one meal': ['0% green', 'no alert'],
      'Eli, three days, busy': ['0% green', 'no alert'],
      'Fay, three days, silent': ['0% green', 'no alert'],
      'Gus, day 8, silent': ['33% amber', 'no alert', GAPS.app, GAPS.meal],
      'Hana, day 12, busy': ['0% green', 'no alert'],
      'Ines, day 12, silent': [
        '58% amber',
        'no alert',
        GAPS.app,
        GAPS.note,
        GAPS.workout,
        GAPS.meal,
      ],
      'Jon, day 20, silent': ['73% red', 'alert', ...Object.values(GAPS)],
      'Ben, two years, silent': ['73% red', 'alert', ...Object.values(GAPS)],
      'Cleo, two years, busy, stopped the finance app': [
        '0% green',
        'no alert',
        '5+ finance EOD misses in last 7 days',
      ],
    });
  });
});
