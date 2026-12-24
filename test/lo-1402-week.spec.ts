// LO review of #1402: whole nights over an own in-memory server, the engine of main beside the engine of the change.
import { CoachAlertsService } from '../src/coach/coach-alerts.service';
import { PtmHeuristicService as After } from '../src/ptm/ptm-heuristic.service';
import { PtmHeuristicService as Before } from '../src/ptm/ptm-heuristic-lo-before.service';
import { PtmRecomputeService } from '../src/ptm/ptm-recompute.service';
import { bucketize } from '../src/ptm/ptm.types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 4, 4, 4); // the 04:00 UTC run of night 0
type Sig = { t: string; at: number; v?: number };
type Cl = { id: string; created: number; joined: number | null; sigs: Sig[]; kind?: string };

const LAST: Record<string, [string, number]> = {
  app_open_gap_7d: ['app_open', 7],
  coach_note_gap_10d: ['coach_note_received', 10],
  weight_skip_14d: ['weight_logged', 14],
  workout_skip_10d: ['workout_logged', 10],
  meal_skip_7d: ['meal_logged', 7],
};

function run(Engine: any, clients: Cl[], nights: number) {
  const by = new Map(clients.map((c) => [c.id, c]));
  const preds: any[] = [];
  const alerts: any[] = [];
  const q = (w: any) =>
    (by.get(w.user_id)?.sigs ?? [])
      .filter((s) => s.at <= Date.now() && s.t === w.signal_type)
      .filter((s) => !w.recorded_at?.gte || s.at >= +w.recorded_at.gte)
      .filter((s) => !w.recorded_at?.lt || s.at < +w.recorded_at.lt)
      .filter((s) => w.value?.gte === undefined || (s.v ?? 1) >= w.value.gte)
      .sort((a, b) => b.at - a.at)
      .map((s) => ({ id: 's', value: s.v ?? 1, recorded_at: new Date(s.at) }));
  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        const c = by.get(where.id);
        return c && {
          id: c.id, name: c.id, coach_id: 'kim', created_at: new Date(c.created),
          coach_joined_at: c.joined === null ? null : new Date(c.joined),
        };
      },
    },
    userProfile: { findUnique: async () => null },
    clientSignal: {
      count: async ({ where }: any) => q(where).length,
      findFirst: async ({ where }: any) => q(where)[0] ?? null,
      findMany: async ({ where }: any) =>
        clients
          .filter((c) => c.sigs.some((s) => s.at <= Date.now() && s.at >= +where.recorded_at.gte))
          .map((c) => ({ user_id: c.id })),
    },
    ptmPrediction: {
      findFirst: async ({ where }: any) => preds.filter((p) => p.user_id === where.user_id).pop() ?? null,
      create: async ({ data }: any) => {
        const row = { ...data, id: `p${preds.length}`, at: Date.now() };
        preds.push(row);
        return row;
      },
    },
    coachAlert: {
      findFirst: async () => null,
      create: async ({ data }: any) => {
        alerts.push({ ...data, at: Date.now() });
        return data;
      },
    },
  };
  const svc = new PtmRecomputeService(
    prisma, new Engine(prisma), { isActive: async () => false } as any, new CoachAlertsService(prisma),
  );
  return (async () => {
    for (let n = 0; n < nights; n += 1) {
      jest.setSystemTime(T0 + n * DAY);
      expect((await svc.recomputeBatch()).errors).toBe(0);
    }
    return { preds, alerts };
  })();
}

/** Every "no X in N days" reason that was not true, or that the client had no time for. */
function untrue(clients: Cl[], preds: any[]): string[] {
  const by = new Map(clients.map((c) => [c.id, c]));
  const out: string[] = [];
  for (const p of preds) {
    const c = by.get(p.user_id)!;
    for (const f of p.factors) {
      const rule = LAST[f.key];
      if (rule) {
        const [type, days] = rule;
        const since = p.at - days * DAY;
        if ((c.joined ?? c.created) > since) out.push(`${c.id} ${f.key}: with the coach for less than ${days} days`);
        if (c.sigs.some((s) => s.t === type && s.at <= p.at && s.at > since)) out.push(`${c.id} ${f.key}: there was one`);
      }
      if (f.key === 'finance_eod_skip_5plus' && !c.sigs.some((s) => s.t === 'finance_eod')) out.push(`${c.id} finance: never used it`);
    }
  }
  return out;
}

const every = (t: string, from: number, until: number, days: number): Sig[] => {
  const out: Sig[] = [];
  for (let at = from; at <= until; at += days * DAY) out.push({ t, at });
  return out;
};

/** Forty-five clients who join over seven days, at every hour of the day. */
function week(): Cl[] {
  const end = T0 + 60 * DAY;
  return Array.from({ length: 45 }, (_, i) => {
    const joined = T0 - 20 * HOUR + (i % 7) * DAY + ((i * 5) % 24) * HOUR + ((i * 7) % 60) * 60_000;
    const open: Sig[] = [{ t: 'app_open', at: joined }];
    const welcome: Sig[] = i % 2 ? [{ t: 'coach_note_received', at: joined + HOUR }] : [];
    const active = (from: number, until: number) => [
      ...every('app_open', from, until, 1),
      ...every('meal_logged', from, until, 1),
      ...every('workout_logged', from, until, 2),
      ...every('weight_logged', from, until, 7),
      ...every('coach_note_received', from, until, 6),
    ];
    const id = `c${String(i).padStart(2, '0')}`;
    const base = { id, created: joined - (i % 3) * 9 * DAY, joined };
    if ([0, 11, 22, 33].includes(i)) return { ...base, kind: 'quiet from day one', sigs: [...open, ...welcome] };
    if ([5, 16, 27].includes(i)) return { ...base, kind: 'quiet after five days', sigs: [...open, ...welcome, ...active(joined, joined + 5 * DAY)] };
    if ([8, 19].includes(i)) return { ...base, kind: 'opens the app, does nothing else', sigs: [...welcome, ...every('app_open', joined, end, 1)] };
    if ([9, 30].includes(i)) return { ...base, kind: 'trains and opens, no food, no weight', sigs: [...welcome, ...every('app_open', joined, end, 1), ...every('workout_logged', joined, end, 3)] };
    if ([10, 31].includes(i)) return { ...base, kind: 'away for five days', sigs: [...active(joined, joined + 6 * DAY), ...active(joined + 11 * DAY, end)] };
    return { ...base, kind: 'busy', sigs: [...open, ...welcome, ...active(joined + DAY, end)] };
  });
}

describe('LO 1402: the coach whose 45 clients join in one week', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('names only the quiet ones, never in the first 14 days, always within 15 days of the last chance, every reason true', async () => {
    const clients = week();
    const after = await run(After, clients, 35);
    const before = await run(Before, clients, 35);
    const dayOf = (a: any) => (a.at - clients.find((c) => c.id === a.client_id)!.joined!) / DAY;
    const line = (r: any) => r.alerts.map((a: any) => `${a.client_id} (${clients.find((c) => c.id === a.client_id)!.kind}) day ${dayOf(a).toFixed(1)}`);
    console.log('LO-WEEK before', before.alerts.length, 'alerts, in the first 7 days', before.alerts.filter((a) => dayOf(a) < 7).length, JSON.stringify(line(before)));
    console.log('LO-WEEK after', after.alerts.length, 'alerts', JSON.stringify(line(after)));
    console.log('LO-WEEK untrue reasons before', untrue(clients, before.preds).length, 'after', untrue(clients, after.preds).length);
    const perNight = (r: any) => Array.from({ length: 35 }, (_, n) => ['amber', 'red'].map((b) => r.preds.filter((p: any) => p.at === T0 + n * DAY && bucketize(p.risk_score) === b).length).join('/'));
    console.log('LO-WEEK amber/red per night before', perNight(before).join(' '));
    console.log('LO-WEEK amber/red per night after ', perNight(after).join(' '));
    expect(untrue(clients, before.preds).length).toBeGreaterThan(0);
    expect(untrue(clients, after.preds)).toEqual([]);
    const quiet = clients.filter((c) => c.kind!.startsWith('quiet')).map((c) => c.id);
    expect(after.alerts.map((a) => a.client_id).sort()).toEqual(quiet.sort());
    for (const a of after.alerts) {
      const c = clients.find((x) => x.id === a.client_id)!;
      expect(dayOf(a)).toBeGreaterThanOrEqual(14);
      const lastWeight = Math.max(c.joined!, ...c.sigs.filter((s) => s.t === 'weight_logged').map((s) => s.at));
      const lastAny = Math.max(...c.sigs.map((s) => s.at));
      expect(a.at - Math.max(lastWeight + 14 * DAY, lastAny + 10 * DAY)).toBeLessThan(DAY);
    }
  });

  it('the night a long-time client is first named, before and after', async () => {
    const quietFrom = T0 + 9 * DAY - 9 * HOUR; // the last thing Ben did
    const two = T0 - 730 * DAY;
    const till = (weight: number, note: number, workout: number, extra: Sig[] = []): Sig[] => [
      ...every('app_open', quietFrom - 30 * DAY, quietFrom, 1),
      ...every('meal_logged', quietFrom - 30 * DAY, quietFrom, 1),
      ...every('workout_logged', quietFrom - workout * DAY - 30 * DAY, quietFrom - workout * DAY, 2),
      { t: 'weight_logged', at: quietFrom - weight * DAY },
      { t: 'coach_note_received', at: quietFrom - note * DAY },
      ...extra,
    ];
    const ben = (id: string, sigs: Sig[]): Cl => ({ id, created: two, joined: two, sigs });
    const clients = [
      ben('all five up to the last day', till(0, 0, 0)),
      ben('weighed in 3 days earlier', till(3, 0, 0)),
      ben('weighed in 6 days earlier', till(6, 0, 0)),
      ben('no coach note for 5 days before', till(0, 5, 0)),
      ben('no note for 5, no workout for 4 days before', till(0, 5, 4)),
      ben('the coach writes every 9 days', till(0, 0, 0, every('coach_note_received', quietFrom, quietFrom + 40 * DAY, 9))),
      ben('the coach writes every 7 days', till(0, 0, 0, every('coach_note_received', quietFrom, quietFrom + 40 * DAY, 7))),
      ben('the coach writes once, on quiet day 8', till(0, 0, 0, [{ t: 'coach_note_received', at: quietFrom + 8 * DAY }])),
      ben('the coach writes on day 13', till(0, 0, 0, [{ t: 'coach_note_received', at: quietFrom + 13 * DAY }])),
      ben('uses the finance app, all stops', till(0, 0, 0, every('finance_eod', quietFrom - 20 * DAY, quietFrom, 1))),
      ben('opens the app daily, does nothing else', every('app_open', quietFrom - 30 * DAY, quietFrom + 60 * DAY, 1)),
    ];
    const before = await run(Before, clients, 38);
    const after = await run(After, clients, 38);
    const first = (r: any, id: string, test: (p: any) => boolean) => {
      const p = r.preds.find((x: any) => x.user_id === id && x.at > quietFrom && test(x));
      return p ? Math.floor((p.at - quietFrom) / DAY) : 'never';
    };
    const red = (p: any) => p.risk_score > 0.6;
    const listed = (p: any) => p.risk_score > 0.3;
    const rows = clients.map((c) => [c.id, `alert before ${first(before, c.id, red)}`, `alert after ${first(after, c.id, red)}`, `on At risk before ${first(before, c.id, listed)}`, `after ${first(after, c.id, listed)}`]);
    for (const r of rows) console.log('LO-BEN', r.join(' | '));
    expect(rows[0].slice(1, 3)).toEqual(['alert before 10', 'alert after 14']);
    expect(rows[2].slice(1, 3)).toEqual(['alert before 10', 'alert after 10']);
  });
});
