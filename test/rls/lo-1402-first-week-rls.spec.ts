// LO review of #1402: the real night over a real Postgres with every migration. The clients are attached with the
// server's own statement, so the database trigger writes coach_joined_at. Every stored score is held against a sum
// made here from the weights, and every reason against the rows.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { ChurnInterventionService } from '../../src/coach/command-center/churn-intervention.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { CoachAlertEmitter } from '../../src/notifications/emitters/coach-alert.emitter';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import { PtmRecomputeService } from '../../src/ptm/ptm-recompute.service';
import { PtmWeightedService } from '../../src/ptm/ptm-weighted.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl({ required: true });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REAL = Date.now();
const night = (n: number) => REAL + 9 * HOUR + n * DAY;
jest.setTimeout(400_000);

type Sig = { t: string; at: number };
type Cl = { id: string; name: string; kind: string; off: number; oldAccount: boolean; sigs: Sig[] };
const every = (t: string, from: number, until: number, days: number): Sig[] => {
  const out: Sig[] = [];
  for (let at = from; at <= until; at += days * DAY) out.push({ t, at });
  return out;
};

describe('LO 1402 live: 45 clients join coach Kim in one week, and Ben moves to Kim', () => {
  const prisma: any = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const KIM = randomUUID();
  const LEE = randomUUID();
  const BEN = randomUUID();
  const inbox: any[] = [];
  const pushes: any[] = [];
  const recompute = new PtmRecomputeService(
    prisma,
    new PtmHeuristicService(prisma),
    new PtmWeightedService(prisma),
    new CoachAlertsService(
      prisma,
      new CoachAlertEmitter({
        createNotification: async (x: any) => { inbox.push(x); return { id: 'n' }; },
        sendPush: async (x: any) => { pushes.push(x); return { id: 'p' }; },
      } as any),
    ),
  );
  const board = new AdminPtmService(prisma, {} as any, {} as any, recompute);

  const clients: Cl[] = Array.from({ length: 45 }, (_, i) => {
    const off = (i % 7) * DAY + ((i * 5) % 9) * HOUR;
    const joined = REAL + off;
    const end = joined + 60 * DAY;
    const active = (until: number) => ['app_open', 'meal_logged', 'workout_logged', 'weight_logged'].flatMap((t) => every(t, joined + 7 * 60_000, until, 1));
    const note = every('coach_note_received', joined + 11 * 60_000, end, 6);
    const open = { t: 'app_open', at: joined + 5 * 60_000 };
    const base = { id: randomUUID(), name: `Client ${String(i).padStart(2, '0')}`, off, oldAccount: i % 3 !== 0 };
    // An account from before (no coach yet) had opened the app and used the finance app or not.
    if ([0, 11, 22].includes(i)) return { ...base, kind: 'quiet from day one', sigs: [open] };
    if ([5, 16].includes(i)) return { ...base, kind: 'quiet after four busy days', sigs: [open, ...active(joined + 4 * DAY), note[0]] };
    if (i === 8) return { ...base, kind: 'opens the app, does nothing else', sigs: every('app_open', joined, end, 1) };
    if (i === 9) return { ...base, kind: 'busy, stopped the finance app', sigs: [...active(end), ...note, ...every('finance_eod', joined, joined + 3 * DAY, 1)] };
    return { ...base, kind: 'busy', sigs: [open, ...active(end), ...note] };
  });
  const benSigs: Sig[] = [
    ...['app_open', 'meal_logged', 'workout_logged', 'weight_logged', 'coach_note_received'].flatMap((t) => every(t, REAL - 40 * DAY, REAL - 16 * DAY, 1)),
    { t: 'app_open', at: REAL + 2 * HOUR },
  ];
  const started = new Map<string, number>();
  const all = () => [...clients.map((c) => ({ id: c.id, sigs: c.sigs })), { id: BEN, sigs: benSigs }];

  const shift = async (id: string, to: number) => {
    await prisma.$executeRawUnsafe('ALTER TABLE "User" DISABLE TRIGGER "User_coach_joined_at"');
    await prisma.user.update({ where: { id }, data: { coach_joined_at: new Date(to) } });
    await prisma.$executeRawUnsafe('ALTER TABLE "User" ENABLE TRIGGER "User_coach_joined_at"');
  };
  const joinedAt = async (id: string): Promise<number | null> =>
    (await prisma.user.findUnique({ where: { id }, select: { coach_joined_at: true } })).coach_joined_at?.getTime() ?? null;
  const user = (id: string, name: string, role: string, created: number) =>
    prisma.user.create({ data: { id, supabase_id: randomUUID(), email: `lo-${id}`, name, role, created_at: new Date(created) } });

  // The sum from the weights, made here and not by the engine.
  const oracle = (sigs: Sig[], start: number, now: number) => {
    const age = (t: string) => Math.min(...sigs.filter((s) => s.t === t && s.at <= now).map((s) => now - s.at), Infinity) / DAY;
    const had = (now - start) / DAY;
    const gap = (t: string, n: number) => age(t) >= n && had >= n;
    const fin = sigs.filter((s) => s.t === 'finance_eod' && s.at <= now);
    const cents = (gap('app_open', 7) ? 25 : 0) + (gap('coach_note_received', 10) ? 15 : 0) + (gap('weight_logged', 14) ? 15 : 0)
      + (gap('workout_logged', 10) ? 10 : 0) + (gap('meal_logged', 7) ? 8 : 0)
      + (fin.filter((s) => now - s.at <= 7 * DAY).length < 3 && fin.some((s) => now - s.at > 7 * DAY) ? 12 : 0)
      - (age('coach_note_received') <= 7 ? 10 : 0) - (age('workout_logged') <= 3 ? 10 : 0);
    return Math.max(0, cents) / 100;
  };

  beforeAll(async () => {
    jest.useFakeTimers({
      now: REAL,
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    await user(KIM, 'Kim', 'coach', REAL - 900 * DAY);
    await user(LEE, 'Lee', 'coach', REAL - 900 * DAY);
    await user(BEN, 'Ben', 'student', REAL - 730 * DAY);
    await prisma.user.updateMany({ where: { id: BEN, role: 'student', coach_id: null }, data: { coach_id: LEE } });
    await shift(BEN, REAL - 700 * DAY);
    started.set(BEN, REAL - 700 * DAY);
    for (const c of clients) await user(c.id, c.name, 'student', c.oldAccount ? REAL + c.off - 40 * DAY : REAL + c.off);
  });
  afterAll(async () => {
    jest.useRealTimers();
    await prisma.$disconnect();
  });

  it('26 nights: every score is the true sum, nobody new is named before day 14, the quiet ones are named in time', async () => {
    const told: string[] = [];
    const early: string[] = [];
    const wrong: string[] = [];
    const seen = new Set<string>();
    const table: string[] = [];
    let sent = REAL - 100 * DAY;
    for (let n = -1; n <= 26; n += 1) {
      const now = night(n);
      if (n === 0) {
        // The move of a removed sub-coach's clients (team-mode.service.ts): the trigger writes the new start.
        await prisma.user.updateMany({ where: { id: { in: [BEN] } }, data: { coach_id: KIM } });
        const at = (await joinedAt(BEN))!;
        expect(Math.abs(at - REAL)).toBeLessThan(10 * 60_000);
        started.set(BEN, at);
      }
      for (const c of clients) {
        if (started.has(c.id) || REAL + c.off > now) continue;
        // The join by code or purchase (join-package.ts, invite-codes.service.ts).
        const res = await prisma.user.updateMany({ where: { id: c.id, role: 'student', coach_id: null }, data: { coach_id: KIM } });
        expect(res.count).toBe(1);
        const at = (await joinedAt(c.id))!;
        expect(Math.abs(at - REAL)).toBeLessThan(10 * 60_000);
        if (c.off > 0) await shift(c.id, REAL + c.off);
        started.set(c.id, (await joinedAt(c.id))!);
      }
      const rows = all().filter((c) => started.has(c.id)).flatMap((c) => c.sigs.filter((s) => s.at > sent && s.at <= now).map((s) => ({ user_id: c.id, signal_type: s.t, value: 1, recorded_at: new Date(s.at) })));
      if (rows.length) await prisma.clientSignal.createMany({ data: rows });
      sent = now;
      jest.setSystemTime(now);
      const report = await recompute.recomputeBatch();
      expect(report.errors).toBe(0);
      const fresh = (await prisma.ptmPrediction.findMany({ orderBy: { computed_at: 'asc' } })).filter((p: any) => !seen.has(p.id));
      const colours = { green: 0, amber: 0, red: 0 };
      for (const p of fresh) {
        seen.add(p.id);
        const c = all().find((x) => x.id === p.user_id)!;
        const want = oracle(c.sigs, started.get(p.user_id)!, now);
        if (Math.abs(want - p.risk_score) > 1e-9) wrong.push(`night ${n} ${p.user_id}: stored ${p.risk_score}, sum ${want}`);
        colours[p.risk_score > 0.6 ? 'red' : p.risk_score > 0.3 ? 'amber' : 'green'] += 1;
      }
      table.push(`${n}:${colours.green}/${colours.amber}/${colours.red}`);
      const alerts = await prisma.coachAlert.findMany({ orderBy: { created_at: 'asc' } });
      for (const a of alerts.slice(told.length)) {
        const name = a.client_id === BEN ? 'Ben' : clients.find((c) => c.id === a.client_id)!.name;
        const kind = clients.find((c) => c.id === a.client_id)?.kind ?? 'moved, quiet';
        const day = (now - started.get(a.client_id)!) / DAY;
        told.push(`night ${n}: ${a.coach_id === KIM ? 'Kim' : 'Lee'} told of ${name} (${kind}), day ${day.toFixed(1)} with this coach: ${a.message}`);
        if (a.coach_id === KIM && day < 14) early.push(told[told.length - 1]);
      }
    }
    console.log('LO-LIVE green/amber/red per night', table.join(' '));
    console.log('LO-LIVE told', JSON.stringify(told, null, 1));
    expect(wrong).toEqual([]);
    expect(early).toEqual([]);
    expect(told.filter((t) => t.includes('Lee told of Ben'))).toHaveLength(1);
    expect(told.filter((t) => t.includes('Kim told of Ben'))).toHaveLength(1);
    expect(told.filter((t) => t.includes('quiet from day one'))).toHaveLength(3);
    expect(told.filter((t) => t.includes('quiet after four busy days'))).toHaveLength(2);
    expect(told).toHaveLength(7);
    expect(pushes).toHaveLength(7);
    expect(inbox).toHaveLength(7);
  });

  it('the At risk page and the reach-outs after the last night name the same people with true reasons', async () => {
    const page = await new CommandCenterService(prisma, board, {} as any).getAtRisk(KIM, {});
    const reach = await new ChurnInterventionService(prisma, {} as any, {} as any, {} as any).getChurnAtRisk(KIM, {});
    const rows = page.items.map((i: any) => `${i.display_name} ${i.bucket} ${i.top_factor}`);
    console.log('LO-LIVE at risk', JSON.stringify(rows), 'reach-outs', JSON.stringify(reach.items.map((i: any) => [i.display_name, i.bucket, i.risk_signals.map((s: any) => s.label)])));
    expect(page.items.map((i: any) => i.display_name).sort()).toEqual(reach.items.map((i: any) => i.display_name).sort());
    expect(page.items.map((i: any) => i.display_name).sort()).toEqual(['Ben', 'Client 00', 'Client 05', 'Client 08', 'Client 11', 'Client 16', 'Client 22']);
    expect(JSON.stringify([page, reach])).not.toContain('finance');
  });
});
