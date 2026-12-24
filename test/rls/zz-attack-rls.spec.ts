/** Throwaway, never committed: the press under fire, live, from two connections. */
import { randomUUID } from 'crypto';
import type { AuditWriteInput } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { iso, openScheduling, plus } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const say: string[] = [];
const WEEK = 7 * 24 * 60;
const connect = () => new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } }, log: [{ emit: 'event', level: 'query' }] });
const [one, two] = [connect(), connect()];
let q = 0;
const [sam, lee, jordan, ana, bo, kind, open, ofLee] = Array.from({ length: 8 }, () => randomUUID());
const first = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 2.5 * 86_400_000);
const at = (week: number, minutes = 0) => plus(first, week * WEEK + minutes);
const weeks = (n: number) => Array.from({ length: n }, (_, w) => iso(at(w)));
const auditsOne: AuditWriteInput[] = [];
const auditsTwo: AuditWriteInput[] = [];
let a: Awaited<ReturnType<typeof openScheduling>>;
let b: Awaited<ReturnType<typeof openScheduling>>;
const press = (id: string, more: Record<string, unknown> = {}) => ({ id, client_id: jordan, session_type_id: kind, starts: weeks(12), ...more });
const settle = async () => { for (let i = 0; i < 400; i++) { if ((await one.coachingSession.count({ where: { status: 'scheduled', calendar_event_id: null } })) === 0) return; await new Promise((r) => setTimeout(r, 20)); } };
const clean = async () => { await settle(); await one.coachingSession.deleteMany({ where: { coach_id: { in: [sam, lee] } } }); for (const l of [a.inbox, b.inbox, a.pushes, b.pushes, auditsOne, auditsTwo]) l.length = 0; };
const booked = () => [...auditsOne, ...auditsTwo].filter((r) => r.action === 'session.booked_by_coach').length;

beforeAll(async () => {
  Reflect.apply(one.$on, one, ['query', () => void (q += 1)]);
  const user = (id: string, name: string, coach_id: string | null) => one.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
  await user(sam, 'Sam', null); await user(lee, 'Lee', null);
  await user(jordan, 'Jordan', sam); await user(ana, 'Ana', sam); await user(bo, 'Bo', lee);
  await one.coachProfile.create({ data: { user_id: sam, timezone: 'America/Phoenix', invite_code: sam.slice(0, 8) } });
  await one.sessionType.createMany({ data: [
    { id: kind, coach_id: sam, name: 'Strength', duration_minutes: 60 },
    { id: open, coach_id: sam, name: 'Open', duration_minutes: 60, auto_approve: true },
    { id: ofLee, coach_id: lee, name: 'Strength', duration_minutes: 60 } ] });
  await one.coachAvailability.createMany({ data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: sam, day_of_week, start_minute: 240, end_minute: 720 })) });
  a = await openScheduling(one, (id) => one.user.findUnique({ where: { id } }), auditsOne);
  b = await openScheduling(two, (id) => two.user.findUnique({ where: { id } }), auditsTwo);
}, 60_000);
afterAll(async () => { await a.close(); await b.close(); await one.$disconnect(); await two.$disconnect(); process.stdout.write(`\nSAY ${say.join('\nSAY ')}\nSAY END\n`); });

it('a) the same press from two servers at once, 25 rounds, and once more', async () => {
  const seen: Record<string, number> = {};
  for (let i = 0; i < 25; i++) {
    const id = randomUUID();
    const r = await Promise.all([a.book(press(id), sam), b.book(press(id), sam)]);
    r.push(await b.book(press(id, { starts: weeks(2) }), sam));
    const rows = await one.coachingSession.count({ where: { series_id: id } });
    const key = `${r.map((x) => `${x.status}/${x.body.count}`)} rows ${rows} inbox ${a.inbox.length + b.inbox.length} pushes ${a.pushes.length + b.pushes.length} audit ${booked()}`;
    seen[key] = (seen[key] ?? 0) + 1;
    await clean();
  }
  say.push(`a ${JSON.stringify(seen)}`);
}, 240_000);

it('b) Ana books the seventh week in the same second, 40 rounds', async () => {
  const seen: Record<string, number> = {};
  for (let i = 0; i < 40; i++) {
    const id = randomUUID();
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const [coach, client] = await Promise.all([
      wait(i % 4 === 0 ? 0 : (i % 7) * 2).then(() => a.book(press(id), sam)),
      wait(i % 4 === 0 ? (i % 5) * 2 : 0).then(() => b.post('sessions', { coach_id: sam, session_type_id: open, start_at: iso(at(6)), end_at: iso(at(6, 60)), title: 'x' }, ana)),
    ]);
    const jordans = await one.coachingSession.count({ where: { client_id: jordan } });
    const anas = await one.coachingSession.count({ where: { client_id: ana } });
    const named = coach.status === 409 ? ` names ${JSON.stringify(coach.body.starts) === JSON.stringify([iso(at(6))])}` : '';
    const key = `coach ${coach.status}${named} client ${client.status} ${client.body.code ?? ''} | Jordan ${jordans} Ana ${anas} | notices to Jordan ${a.inbox.length} audit ${booked()}`;
    seen[key] = (seen[key] ?? 0) + 1;
    await clean();
  }
  say.push(`b ${JSON.stringify(seen)}`);
}, 240_000);

it('c) two coaches with the same id, 25 rounds', async () => {
  const seen: Record<string, number> = {};
  for (let i = 0; i < 25; i++) {
    const id = randomUUID();
    const r = await Promise.all([a.book(press(id, { starts: weeks(3) }), sam), b.book(press(id, { starts: weeks(3), client_id: bo, session_type_id: ofLee }), lee)]);
    const rows = await one.coachingSession.findMany({ where: { series_id: id }, select: { coach_id: true } });
    const key = `${r.map((x) => `${x.status} ${x.body.code ?? ''}`).sort()} rows ${rows.length} of ${new Set(rows.map((x) => x.coach_id)).size} coach, notices ${a.inbox.length + b.inbox.length}`;
    seen[key] = (seen[key] ?? 0) + 1;
    await clean();
  }
  say.push(`c ${JSON.stringify(seen)}`);
}, 240_000);

it('f) 52 sessions, in an empty and in a full calendar', async () => {
  for (const full of [false, true]) {
    if (full) await one.coachingSession.createMany({ data: Array.from({ length: 365 * 8 }, (_, i) => { const s = plus(first, Math.floor(i / 8) * 1440 + 75 + (i % 8) * 40); return { coach_id: sam, client_id: ana, session_type_id: kind, status: 'scheduled' as const, title: 'S', calendar_event_id: 'x', start_at: s, end_at: plus(s, 30) }; }) });
    for (const n of [1, 12, 52, 52]) {
      const id = randomUUID();
      q = 0; const t = Date.now();
      const r = await a.book(press(id, { starts: weeks(n) }), sam);
      const [ms, spent] = [Date.now() - t, q];
      await settle();
      say.push(`f ${full ? 'full' : 'empty'} ${n}: ${r.status} ${r.body.count}, ${ms} ms, ${spent} statements at the answer; the work after it ended at ${Date.now() - t} ms, ${q} statements`);
      await one.coachingSession.deleteMany({ where: { client_id: jordan } });
    }
  }
  await clean();
}, 240_000);

it('h) one of the row cancelled with all that follow, then the same press again', async () => {
  const id = randomUUID();
  await a.book(press(id), sam); await settle();
  const rows = await one.coachingSession.findMany({ where: { series_id: id }, orderBy: { start_at: 'asc' } });
  const cut = await b.post(`sessions/${rows[4].id}/cancel`, { following: true, expected_start_at: iso(at(4)) }, sam);
  const states = async () => (await one.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } })).map((s) => s.status[0]).join('');
  const before = await states();
  const again = await a.book(press(id), sam);
  say.push(`h cancel ${cut.status} -> ${before}; again ${again.status} ${again.body.count} -> ${await states()}; notices ${a.inbox.length + b.inbox.length}: ${[...a.inbox, ...b.inbox].map((n) => n.body).join(' / ')}`);
  const other = await a.book(press(randomUUID()), sam);
  say.push(`h a new press on the same dates: ${other.status} taken ${other.body.starts?.length}`);
  const rest = await a.book(press(randomUUID(), { starts: weeks(12).slice(4) }), sam);
  say.push(`h a new press on the dates that came free: ${rest.status} ${rest.body.count}`);
  await clean();
}, 60_000);

it('x) the client is moved to another coach while the press runs, 20 rounds', async () => {
  const seen: Record<string, number> = {};
  for (let i = 0; i < 20; i++) {
    const [r] = await Promise.all([a.book(press(randomUUID(), { starts: weeks(4) }), sam), two.user.update({ where: { id: jordan }, data: { coach_id: lee } })]);
    const rows = await one.coachingSession.count({ where: { client_id: jordan } });
    const key = `${r.status} ${r.body.code ?? ''} rows ${rows}`;
    seen[key] = (seen[key] ?? 0) + 1;
    await one.user.update({ where: { id: jordan }, data: { coach_id: sam } });
    await clean();
  }
  say.push(`x ${JSON.stringify(seen)}`);
}, 120_000);
