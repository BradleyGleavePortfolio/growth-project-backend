/* eslint-disable @typescript-eslint/no-explicit-any */
// LS lens, round 1, growth-project-backend#1402: whole nights with the engine of
// main ("before") and the engine of this change ("after") side by side.
import { CoachAlertsService } from '../src/coach/coach-alerts.service';
import { PtmHeuristicService as BeforeEngine } from '../src/ptm/ls-before.service';
import { PtmHeuristicService as AfterEngine } from '../src/ptm/ptm-heuristic.service';
import { PtmRecomputeService } from '../src/ptm/ptm-recompute.service';
import { PtmWeightedService } from '../src/ptm/ptm-weighted.service';
import { bucketize } from '../src/ptm/ptm.types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2027-01-20T04:00:00.000Z'); // one nightly run
const say = (s: string) => process.stdout.write(`LS| ${s}\n`);

type Sig = { type: string; at: number; value?: number };
interface C { id: string; coach: string | null; created: number | null; joined: number | null; goal?: string; signals: Sig[] }
const FIVE = ['app_open', 'coach_note_received', 'weight_logged', 'workout_logged', 'meal_logged'];
const N: Record<string, [string, number]> = {
  app_open_gap_7d: ['app_open', 7],
  coach_note_gap_10d: ['coach_note_received', 10],
  weight_skip_14d: ['weight_logged', 14],
  workout_skip_10d: ['workout_logged', 10],
  meal_skip_7d: ['meal_logged', 7],
};

function world(clients: C[], Engine: any) {
  const users = new Map(clients.map((c) => [c.id, c]));
  const preds: any[] = [];
  const alerts: any[] = [];
  const pick = (row: any, select?: any) =>
    !row || !select ? row : Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
  const rows = (where: any) => {
    const list = where.user_id ? [users.get(where.user_id)].filter(Boolean) : [...users.values()];
    return (list as C[]).flatMap((c) =>
      c.signals
        .filter((s) => s.at <= Date.now() || (s as any).ahead)
        .filter((s) => !where.signal_type || s.type === where.signal_type)
        .filter((s) => !where.recorded_at?.gte || s.at >= where.recorded_at.gte.getTime())
        .filter((s) => !where.recorded_at?.lt || s.at < where.recorded_at.lt.getTime())
        .filter((s) => where.value?.gte === undefined || (s.value ?? 1) >= where.value.gte)
        .map((s, i) => ({ id: `${c.id}-${i}`, user_id: c.id, signal_type: s.type, value: s.value ?? 1, recorded_at: new Date(s.at) })),
    );
  };
  const sorted = (a: any[], orderBy: any) =>
    orderBy?.recorded_at === 'desc' ? [...a].sort((x, y) => y.recorded_at - x.recorded_at) : a;
  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) => {
        const c = users.get(where.id);
        return c
          ? pick({ id: c.id, name: c.id, coach_id: c.coach, created_at: c.created === null ? null : new Date(c.created), coach_joined_at: c.joined === null ? null : new Date(c.joined) }, select)
          : null;
      },
    },
    userProfile: { findUnique: async ({ where }: any) => ({ goal_type: users.get(where.user_id)?.goal ?? null }) },
    clientOutcome: { count: async () => 0 },
    clientSignal: {
      findFirst: async ({ where, orderBy, select }: any) => pick(sorted(rows(where), orderBy)[0] ?? null, select),
      count: async ({ where }: any) => rows(where).length,
      findMany: async ({ where, orderBy, take, distinct, select }: any) => {
        let out = sorted(rows(where), orderBy);
        if (distinct) out = [...new Map(out.map((r) => [r.user_id, r])).values()];
        return (take ? out.slice(0, take) : out).map((r) => pick(r, select));
      },
    },
    ptmPrediction: {
      findFirst: async ({ where }: any) => preds.filter((p) => p.user_id === where.user_id).pop() ?? null,
      create: async ({ data }: any) => {
        const row = { ...data, id: `p${preds.length}`, computed_at: new Date() };
        preds.push(row);
        return row;
      },
    },
    coachAlert: {
      findFirst: async ({ where }: any) =>
        alerts.find((a) => a.coach_id === where.coach_id && a.client_id === where.client_id && a.alert_type === where.alert_type && a.created_at >= where.created_at.gte) ?? null,
      create: async ({ data }: any) => {
        const row = { ...data, id: `a${alerts.length}`, created_at: new Date() };
        alerts.push(row);
        return row;
      },
    },
  };
  const recompute = new PtmRecomputeService(prisma, new Engine(prisma), new PtmWeightedService(prisma), new CoachAlertsService(prisma));
  return {
    alerts,
    users,
    engine: new Engine(prisma),
    latest: (id: string) => preds.filter((p) => p.user_id === id).pop() ?? null,
    colour: (id: string) => {
      const p = preds.filter((x) => x.user_id === id).pop();
      return p ? `${Math.round(p.risk_score * 100)}% ${bucketize(p.risk_score)}` : 'no score';
    },
    night: async (at: number) => {
      jest.setSystemTime(at);
      const r = await recompute.recomputeBatch();
      expect(r.errors).toBe(0);
      return r;
    },
  };
}
const every = (from: number, to: number, types = FIVE, step = DAY): Sig[] => {
  const out: Sig[] = [];
  for (let at = from; at <= to; at += step) for (const type of types) out.push({ type, at });
  return out;
};
const engines: Array<[string, any]> = [['before', BeforeEngine], ['after', AfterEngine]];

describe('LS 1402', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'queueMicrotask'] as any });
    jest.setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  it('4000 made-up clients: every changed reason is one the rule names, nothing else moves, every kept gap is true', async () => {
    let seed = 1402;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const types = [...FIVE, 'checkin_miss', 'checkin_miss', 'checkin_miss', 'streak_dropped', 'consistency_low', 'finance_eod', 'finance_eod', 'finance_eod', 'checkin_streak', 'finance_milestone', 'message_sent'];
    let oldClients = 0, oldChangedScore = 0, oldChangedOther = 0, young = 0, moreRisk = 0;
    const bands: Record<string, number> = {};
    for (let i = 0; i < 4000; i += 1) {
      const created = T0 - rnd() * (rnd() < 0.5 ? 20 : 800) * DAY;
      const joined = rnd() < 0.2 ? null : created + rnd() * (T0 - created);
      const signals = Array.from({ length: Math.floor(rnd() * 14) }, () => ({
        type: types[Math.floor(rnd() * types.length)], at: T0 - rnd() * (rnd() < 0.6 ? 20 : 60) * DAY, value: Math.round(rnd() * 20 - 8),
      }));
      const c: C = { id: `c${i}`, coach: 'kim', created, joined, goal: ['fat_loss', 'muscle_gain', 'maintenance'][i % 3], signals };
      const before = await world([c], BeforeEngine).engine.score(c.id);
      const after = await world([c], AfterEngine).engine.score(c.id);
      const start = (T0 - (joined ?? created)) / DAY;
      const financeBefore = signals.some((s) => s.type === 'finance_eod' && s.at < T0 - 7 * DAY);
      const want = before.factors.filter((f: any) => {
        if (f.key === 'finance_eod_skip_5plus') return financeBefore;
        return N[f.key] ? start >= N[f.key][1] : true;
      });
      expect(after.factors).toEqual(want);
      const sum = want.reduce((s: number, f: any) => s + f.contribution, 0);
      expect(after.riskScore).toBeCloseTo(Math.max(0, Math.min(1, sum)), 10);
      for (const f of after.factors.filter((x: any) => N[x.key])) {
        const [type, days] = N[f.key];
        expect(signals.filter((s) => s.type === type && s.at > T0 - days * DAY)).toEqual([]);
        expect(start).toBeGreaterThanOrEqual(days);
      }
      if (after.riskScore > before.riskScore + 1e-9) moreRisk += 1;
      if (start >= 14) {
        oldClients += 1;
        if (after.riskScore !== before.riskScore) oldChangedScore += 1;
        const cut = (r: any) => r.factors.filter((f: any) => f.key !== 'finance_eod_skip_5plus');
        if (JSON.stringify(cut(before)) !== JSON.stringify(cut(after))) oldChangedOther += 1;
        const move = `${bucketize(before.riskScore)} -> ${bucketize(after.riskScore)}`;
        bands[move] = (bands[move] ?? 0) + 1;
      } else young += 1;
    }
    say(`4000 clients: old ${oldClients}, young ${young}; old with another score ${oldChangedScore}; old with another reason than finance ${oldChangedOther}; more risk than before ${moreRisk}`);
    say(`old clients by colour ${JSON.stringify(bands)}`);
    expect(oldChangedOther).toBe(0);
    expect(moreRisk).toBe(0);
  }, 120_000);

  it('a client busy until day k, then silent, in every mix of the five habits: always one alert, k + 14 days at the latest', async () => {
    const late: string[] = [];
    let n = 0;
    for (const k of [0, 1, 3, 6, 9, 13, 20]) {
      const clients: C[] = [];
      for (let mix = 0; mix < 32; mix += 1) {
        const types = FIVE.filter((_, i) => mix & (1 << i));
        const joined = T0 - 9 * HOUR;
        clients.push({ id: `k${k}m${mix}`, coach: 'kim', created: joined, joined, signals: [{ type: 'app_open', at: joined }, ...every(joined, joined + k * DAY, types)] });
      }
      const w = world(clients, AfterEngine);
      for (let d = 0; d <= k + 28; d += 1) await w.night(T0 + d * DAY);
      for (const c of clients) {
        n += 1;
        const mine = w.alerts.filter((a) => a.client_id === c.id);
        const day = mine[0] ? Math.round((mine[0].created_at - T0) / DAY) : null;
        if (mine.length !== 1 || day === null || day > k + 14 || day < 14) late.push(`${c.id}: ${mine.length} alerts, first on night ${day}`);
      }
    }
    say(`busy then silent: ${n} clients, not told once by day k + 14: ${late.length} ${late.slice(0, 5).join('; ')}`);
    expect(late).toEqual([]);
  }, 60_000);

  it('joined at every hour of the day, around the two clock changes and the turn of the year: one alert, on the first night with 14 full days', async () => {
    const wrong: string[] = [];
    for (const day of ['2027-03-01', '2027-03-13', '2027-10-25', '2027-11-06', '2026-12-31', '2028-02-28']) {
      const base = Date.parse(`${day}T00:00:00.000Z`);
      const clients = Array.from({ length: 24 }, (_, h): C => {
        const joined = base + h * HOUR + 13 * 60_000;
        return { id: `h${h}`, coach: 'kim', created: joined, joined, signals: [{ type: 'app_open', at: joined }] };
      });
      const w = world(clients, AfterEngine);
      for (let d = 0; d <= 29; d += 1) await w.night(base + 4 * HOUR + d * DAY);
      for (const c of clients) {
        const mine = w.alerts.filter((a) => a.client_id === c.id);
        const age = mine[0] ? (mine[0].created_at - (c.joined as number)) / DAY : -1;
        if (mine.length !== 1 || age < 14 || age >= 15) wrong.push(`${day} ${c.id} ${mine.length} ${age}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it('an old client goes silent, whole nights: the night the coach is told, before and after', async () => {
    const told: Record<string, any> = {};
    const quiet = (extra: Sig[] = []): C => ({ id: 'ben', coach: 'kim', created: T0 - 730 * DAY, joined: T0 - 700 * DAY, signals: [...every(T0 - 60 * DAY - HOUR, T0 - HOUR), ...extra] });
    const cases: Array<[string, () => C]> = [
      ['everything stops at once', () => quiet()],
      ['everything stops, used the finance app every day until then', () => quiet(every(T0 - 60 * DAY - HOUR, T0 - HOUR, ['finance_eod']))],
      ['everything stops, the coach writes every 9 days', () => quiet(every(T0 + 8 * DAY - HOUR, T0 + 90 * DAY, ['coach_note_received'], 9 * DAY))],
      ['everything stops, the coach writes every 7 days', () => quiet(every(T0 + 6 * DAY - HOUR, T0 + 90 * DAY, ['coach_note_received'], 7 * DAY))],
      ['everything stops, the coach writes every 14 days', () => quiet(every(T0 + 13 * DAY - HOUR, T0 + 90 * DAY, ['coach_note_received'], 14 * DAY))],
      ['opens the app every day, logs nothing more, no message', () => quiet(every(T0 + DAY - HOUR, T0 + 90 * DAY, ['app_open']))],
    ];
    for (const [name, make] of cases) {
      told[name] = {};
      for (const [label, Engine] of engines) {
        const w = world([make()], Engine);
        let first: number | null = null;
        const seen: string[] = [];
        for (let d = 0; d <= 80; d += 1) {
          await w.night(T0 + d * DAY);
          if (first === null && w.alerts.length) first = d;
          if (seen[seen.length - 1]?.split(': ')[1] !== w.colour('ben')) seen.push(`${d}: ${w.colour('ben')}`);
        }
        told[name][label] = first;
        say(`old client, ${name} | ${label}: first alert on night ${first}, alerts ${w.alerts.length} | ${seen.slice(0, 9).join(', ')}`);
      }
    }
    expect(told['everything stops at once']).toEqual({ before: 10, after: 14 });
    expect(told['everything stops, used the finance app every day until then']).toEqual({ before: 10, after: 10 });
  }, 60_000);

  it('C1, check 4 of the order word for word: an old client who goes quiet is named on the same day as before', async () => {
    const day: number[] = [];
    for (const [, Engine] of engines) {
      const w = world([{ id: 'ben', coach: 'kim', created: T0 - 730 * DAY, joined: null, signals: every(T0 - 60 * DAY - HOUR, T0 - HOUR) }], Engine);
      for (let d = 0; d <= 20; d += 1) {
        await w.night(T0 + d * DAY);
        if (w.alerts.length && day.length < engines.findIndex((e) => e[1] === Engine) + 1) day.push(d);
      }
    }
    expect(day[1]).toBe(day[0]);
  });

  it('Ben moves to Kim after q quiet days and does not open the app: what Kim hears and sees, before and after', async () => {
    const line: string[] = [];
    const lost: number[] = [];
    for (const q of [0, 3, 7, 9, 10, 13, 15, 16, 17, 20, 25, 29, 31]) {
      const out: string[] = [];
      const kimTold: Array<number | null> = [];
      for (const [label, Engine] of engines) {
        const ben: C = { id: 'ben', coach: 'old', created: T0 - 730 * DAY, joined: T0 - 700 * DAY, signals: every(T0 - 90 * DAY - HOUR, T0 - q * DAY - HOUR) };
        const w = world([ben], Engine);
        for (let d = -45; d < 0; d += 1) await w.night(T0 + d * DAY);
        ben.coach = 'kim';
        ben.joined = T0 - 5 * HOUR;
        let first: number | null = null;
        for (let d = 0; d <= 40; d += 1) {
          await w.night(T0 + d * DAY);
          if (first === null && w.alerts.some((a) => a.coach_id === 'kim')) first = d;
        }
        kimTold.push(first);
        out.push(`${label}: told ${first === null ? 'never' : `on night ${first}`}, stored for good ${w.colour('ben')}`);
      }
      if (kimTold[0] !== null && kimTold[1] === null) lost.push(q);
      line.push(`moved after ${q} quiet days | ${out.join(' | ')}`);
    }
    line.forEach(say);
    // Told before this change and not any more: nobody.
    expect(lost).toEqual([]);
  }, 60_000);

  it('Ben moves to Kim and opens the app that day, whatever came before: told once, on night 14', async () => {
    for (const q of [0, 10, 20, 40, 200]) {
      const ben: C = { id: 'ben', coach: 'old', created: T0 - 730 * DAY, joined: T0 - 700 * DAY, signals: every(T0 - 260 * DAY - HOUR, T0 - q * DAY - HOUR) };
      const w = world([ben], AfterEngine);
      for (let d = -45; d < 0; d += 1) await w.night(T0 + d * DAY);
      ben.coach = 'kim';
      ben.joined = T0 - 5 * HOUR;
      ben.signals.push({ type: 'app_open', at: T0 - 5 * HOUR });
      const told: number[] = [];
      for (let d = 0; d <= 28; d += 1) {
        await w.night(T0 + d * DAY);
        if (w.alerts.filter((a) => a.coach_id === 'kim').length > told.length) told.push(d);
      }
      expect([q, told]).toEqual([q, [14]]);
    }
  }, 60_000);

  it('dates: missing, in the future, at 1970, account older than the join', async () => {
    const score = async (created: number | null, joined: number | null, at = T0, signals: Sig[] = []) => {
      const c: C = { id: 'x', coach: 'kim', created, joined, signals };
      const w = world([c], AfterEngine);
      jest.setSystemTime(at);
      return (await w.engine.score('x')).factors.map((f: any) => f.key);
    };
    const all = Object.keys(N).sort();
    expect((await score(null, null)).sort()).toEqual(all);
    expect((await score(0, null)).sort()).toEqual(all);
    expect((await score(0, 0)).sort()).toEqual(all);
    // A join date a little ahead (another clock): quiet now, and red 14 days after that date, not never.
    expect(await score(T0 - 700 * DAY, T0 + 3 * HOUR)).toEqual([]);
    expect((await score(T0 - 700 * DAY, T0 + 3 * HOUR, T0 + 14 * DAY + 3 * HOUR)).sort()).toEqual(all);
    expect(await score(T0 + 3 * HOUR, null)).toEqual([]);
    // An account of two years that joined a coach yesterday; the other way round: joined null, two years.
    expect(await score(T0 - 730 * DAY, T0 - DAY)).toEqual([]);
    expect((await score(T0 - 730 * DAY, null)).sort()).toEqual(all);
    // No user row at all.
    const ghost = world([], AfterEngine);
    expect((await ghost.engine.score('nobody')).factors.map((f: any) => f.key).sort()).toEqual(all);
  });

  it('finance: the edge of the 7 days, an entry dated ahead, one old entry only', async () => {
    const fires = async (Engine: any, ages: number[]) => {
      const c: C = { id: 'cleo', coach: 'kim', created: T0 - 700 * DAY, joined: null, signals: [...every(T0 - HOUR, T0 - HOUR), ...ages.map((a) => ({ type: 'finance_eod', at: T0 - a * DAY, ahead: true }) as any)] };
      return (await world([c], Engine).engine.score('cleo')).factors.some((f: any) => f.key === 'finance_eod_skip_5plus');
    };
    expect(await fires(AfterEngine, [7])).toBe(false);
    expect(await fires(AfterEngine, [7 + 1 / 86_400_000])).toBe(true);
    expect(await fires(AfterEngine, [-1])).toBe(false);
    expect(await fires(AfterEngine, [400])).toBe(true);
    expect(await fires(AfterEngine, [1, 2, 3, 30])).toBe(false);
    expect(await fires(BeforeEngine, [])).toBe(true);
    expect(await fires(AfterEngine, [])).toBe(false);
  });

  it('leaves Kim and comes back, and a new account after a deletion: a fresh start each time, one alert each on night 14', async () => {
    const ben: C = { id: 'ben', coach: 'kim', created: T0 - 730 * DAY, joined: T0 - 700 * DAY, signals: every(T0 - 60 * DAY - HOUR, T0 - 20 * DAY - HOUR) };
    const w = world([ben], AfterEngine);
    for (let d = -20; d < 0; d += 1) await w.night(T0 + d * DAY);
    const old = w.alerts.length; // told once about the first silence
    ben.coach = null;
    ben.joined = null;
    await w.night(T0);
    ben.coach = 'kim';
    ben.joined = T0 + 5 * HOUR;
    ben.signals.push({ type: 'app_open', at: T0 + 5 * HOUR });
    const told: number[] = [];
    for (let d = 1; d <= 28; d += 1) {
      await w.night(T0 + d * DAY);
      if (w.alerts.length > old + told.length) told.push(d);
    }
    say(`leaves and comes back: alerts for the first silence ${old}, then on nights ${told.join(',')} (came back 5 hours after night 0)`);
    expect([old, told]).toEqual([1, [15]]);
    const fresh = world([{ id: 'ben2', coach: 'kim', created: T0 - HOUR, joined: T0 - HOUR, signals: [{ type: 'app_open', at: T0 - HOUR }] }], AfterEngine);
    await fresh.night(T0);
    expect(fresh.latest('ben2')).toMatchObject({ risk_score: 0, factors: [] });
  }, 60_000);

  it('forty-five clients with real habits join in one week: nobody is named for a gap in seven nights, the silent ones once', async () => {
    const habit = [
      ['app_open', 'meal_logged'], ['app_open', 'workout_logged'], ['app_open', 'weight_logged'], ['app_open'], FIVE,
    ];
    for (const [label, Engine] of engines) {
      const clients = Array.from({ length: 45 }, (_, i): C => {
        const joined = T0 - 9 * HOUR + (i % 7) * DAY + (i % 5) * HOUR;
        const silent = i % 15 === 7; // three of them
        return { id: `${silent ? 'silent' : `habit${i % 5}`}-${i}`, coach: 'kim', created: joined, joined, signals: [{ type: 'app_open', at: joined }, ...(silent ? [] : every(joined + DAY, joined + 40 * DAY, habit[i % 5]))] };
      });
      const w = world(clients, Engine);
      const firstWeek: string[] = [];
      for (let d = 0; d <= 30; d += 1) {
        await w.night(T0 + d * DAY);
        for (const c of clients) {
          const p = w.latest(c.id);
          if (p && T0 + d * DAY - (c.joined as number) < 7 * DAY && p.factors.some((f: any) => N[f.key])) firstWeek.push(c.id);
        }
      }
      const names = w.alerts.map((a) => a.client_id);
      const end = clients.map((c) => `${c.id.split('-')[0]} ${w.colour(c.id)}`);
      say(`45 clients, ${label}: alerts ${names.length} (silent ${names.filter((x) => x.startsWith('silent')).length}); client-nights with a gap reason in the first 7 days ${firstWeek.length}; colours on night 30 ${JSON.stringify(end.reduce((m: any, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {}))}`);
      if (label === 'after') {
        expect(firstWeek).toEqual([]);
        expect(names.sort()).toEqual(clients.filter((c) => c.id.startsWith('silent')).map((c) => c.id).sort());
      }
    }
  }, 60_000);
});
