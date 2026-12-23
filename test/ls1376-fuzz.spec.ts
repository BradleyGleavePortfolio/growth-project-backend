// @ts-nocheck
/** Review of #1376: the view against the booking on random calendars, and a plain booking against the code before. */
import { SchedulingSessionLifecycleService as Old } from '../src/scheduling/ls-old-lifecycle';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { RequestSessionDto } from '../src/scheduling/dto/scheduling.dto';
import { ValidationPipe } from '@nestjs/common';
import { ANA, ASK, HEAD, INSTANT, SECOND, SECOND_KIND, WELCOME, id, offerWorld, onMonday, plus, refusal, viewOf, type OfferWorld, type Row } from './utils/time-offer-world';

beforeEach(() => { onMonday(); process.env.FEATURE_MESSAGING_CORE_V2 = 'true'; });
afterEach(() => jest.useRealTimers());

const rng = (seed: number) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const world = (seed: number, span: number, quarter = 15) => {
  const r = rng(seed), int = (n: number) => Math.floor(r() * n), pick = <T>(a: T[]) => a[int(a.length)];
  const w = offerWorld();
  const zone = pick(['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Australia/Lord_Howe', 'America/St_Johns']);
  for (const who of [HEAD, SECOND]) {
    const u = w.db.users.find((x) => x.id === who) as Row;
    u.coach_profile = {
      timezone: zone, booking_min_notice_minutes: pick([5, 60, 1440, 4320]), booking_window_days: pick([10, 30, 120, 365]),
      booking_buffer_before_min: pick([0, 0, 10, 30]), booking_buffer_after_min: pick([0, 0, 15, 45]),
      booking_daily_max: pick([null, null, 1, 2, 3]), booking_cancel_notice_hours: pick([0, 24, 48]),
    };
  }
  w.db.availability = [];
  for (const who of [HEAD, SECOND]) {
    for (let d = 0; d < 7; d++) for (let k = int(3); k > 0; k--) {
      const from = int(80) * 15;
      w.db.addWindow(who, d, from, Math.min(1440, from + 60 + int(40) * 15), r() < 0.15 ? pick([ASK, INSTANT, SECOND_KIND]) : null);
    }
  }
  const start = Date.parse('2026-10-05T00:00:00Z');
  const at = () => new Date(start + int(span * 96) * quarter * 60_000);
  for (let k = int(14); k > 0; k--) {
    const s = at(), who = pick([HEAD, HEAD, SECOND]);
    const e = new Date(s.getTime() + pick([15, 30, 45, 60, 120]) * 60_000);
    const clash = w.db.sessions.some((x) => x.coach_id === who && (x.start_at as Date) < e && (x.end_at as Date) > s);
    if (!clash) w.db.addSession({
      id: id(300 + k), coach_id: who, client_id: pick([ANA, id(12)]), session_type_id: pick([ASK, INSTANT]), start_at: s, end_at: e,
      status: pick(['scheduled', 'requested', 'canceled', 'pending_provider', 'completed']),
      ...(r() < 0.3 ? { request_expires_at: new Date('2026-10-05T14:00:00Z') } : {}),
    });
  }
  for (let k = int(8); k > 0; k--) {
    const date = new Date(start + int(span) * 86_400_000).toISOString().slice(0, 10), whole = r() < 0.4, from = int(80) * 15;
    const kind = pick(['holiday', 'block', 'extra'] as const);
    w.db.addOverride({ coach_id: pick([HEAD, HEAD, SECOND]), date, kind, start_minute: whole && kind !== 'extra' ? null : from, end_minute: whole && kind !== 'extra' ? null : Math.min(1440, from + 60 + int(30) * 15) });
  }
  if (r() < 0.1) w.db.subAssignments = [];
  if (r() < 0.1) void w.db.sessionType.update({ where: { id: ASK }, data: { duration_minutes: 45 } });
  if (r() < 0.05) void w.db.sessionType.update({ where: { id: INSTANT }, data: { archived_at: new Date() } });
  return { w, r, int, pick, at };
};
const keep = (w: OfferWorld) => {
  const s = w.db.sessions.map((x) => ({ ...x })), c = w.db.cards.map((x) => ({ ...x }));
  return () => { w.db.sessions = s.map((x) => ({ ...x })); w.db.cards = c.map((x) => ({ ...x })); };
};

it('view against booking: open if and only if a booking of that moment is accepted', async () => {
  const seen: Row = { open: 0, gone: 0, past: 0 }, wrong: unknown[] = [], codes: Row = {};
  for (let seed = 1; seed <= 900; seed++) {
    const { w, int, pick, at } = world(seed, pick2(seed));
    const cards: Row[] = [];
    for (let n = 1 + int(4); n > 0; n--) {
      const kind = pick([ASK, ASK, INSTANT, WELCOME, SECOND_KIND]), who = kind === SECOND_KIND ? SECOND : HEAD;
      const times = [...new Set(Array.from({ length: 1 + int(3) }, () => at().toISOString()))].sort();
      const m = id(700 + n);
      w.db.messages.push({ id: m, coach_id: HEAD, client_id: ANA, sender_id: who, body: 'x', deleted_at: null, created_at: new Date(), reply_to_id: null });
      const snapshot = { coach_id: who, session_type_id: kind, title: 'x', duration_minutes: 30, coach_timezone: 'UTC', times, booked: null };
      const card = { message_id: m, card_type: 'time_offer', ref_id: kind, snapshot };
      w.db.cards.push(card); cards.push(card);
    }
    const rows = (await w.client.listThread(w.req(ANA), {})) as unknown as Row[];
    const back = keep(w);
    for (const c of cards) {
      const row = rows.find((x) => x.id === c.message_id) as Row, view = viewOf(row);
      for (const t of view.times as Row[]) {
        back();
        const says = await w.book(row, String(t.start_at)).then((s) => `ok:${s.status}`, async (e) => (await refusal(Promise.reject(e))).code);
        seen[String(t.state)] = Number(seen[String(t.state)]) + 1;
        codes[says] = Number(codes[says] ?? 0) + 1;
        const past = t.state === 'past' && says !== 'SESSION_IN_PAST' && says !== 'SESSION_TYPE_UNAVAILABLE' && says !== 'COACH_NOT_BOOKABLE';
        if ((t.state === 'open') !== (says === 'ok:scheduled') || past) wrong.push([seed, t, says]);
      }
    }
    back();
  }
  // eslint-disable-next-line no-console
  console.log('LS-F1', JSON.stringify({ seen, codes, wrong: wrong.length, first: wrong.slice(0, 5) }));
  expect(wrong).toEqual([]);
}, 240_000);
function pick2(seed: number) { return [6, 40, 3, 14][seed % 4]; }

it('sending against booking: what prepare lets through a client can book, and what it refuses carries the code of the booking', async () => {
  const wrong: unknown[] = [], other: unknown[] = [], codes: Row = {};
  for (let seed = 1000; seed < 1900; seed++) {
    const { w, pick, at } = world(seed, 5);
    const kind = pick([ASK, INSTANT, SECOND_KIND, WELCOME]), who = kind === SECOND_KIND ? SECOND : HEAD, start = at().toISOString();
    const sent = await w.send([start], { session_type_id: kind }, who).then((m) => m, (e) => refusal(Promise.reject(e)));
    const len = kind === ASK ? Number(w.db.sessionTypes.find((t) => t.id === ASK)?.duration_minutes) : 30;
    const body = { coach_id: who, session_type_id: kind, title: 'x', start_at: start, end_at: plus(start, len) };
    const dto = await new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }).transform(body, { type: 'body', metatype: RequestSessionDto });
    const before = w.db.sessions.length;
    const says = await w.scheduling.requestSession(w.actor(ANA), dto).then(() => 'ok', async (e) => (await refusal(Promise.reject(e))).code);
    const got = 'code' in sent ? String((sent as Row).code) : 'ok';
    codes[got] = Number(codes[got] ?? 0) + 1;
    // Three open requests refuse a plain booking, never an offer.
    const noChat = got === 'Not Found' && says === 'COACH_NOT_BOOKABLE';
    if ((got === 'ok') !== (says === 'ok') && says !== 'PENDING_REQUEST_LIMIT') wrong.push([seed, start, got, says, before]);
    else if (got !== says && !noChat && says !== 'PENDING_REQUEST_LIMIT') other.push([seed, got, says]);
  }
  // eslint-disable-next-line no-console
  console.log('LS-F2', JSON.stringify({ codes, wrong: wrong.length, first: wrong.slice(0, 6), otherCode: other.length, others: other.slice(0, 8) }));
  expect(wrong).toEqual([]);
}, 240_000);

const leaves = (a: unknown, b: unknown, at = ''): string[] => {
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => leaves((a as Row)[k], (b as Row)[k], `${at}.${k}`));
  }
  return a === b ? [] : [at];
};
it('a booking without the field: answer, rows, notices, audit rows and pings as before', async () => {
  const diff: unknown[] = [], codes: Row = {}, fields: Row = {}, control: Row = {};
  for (let seed = 3000; seed < 3900; seed++) {
    const run = async (old: boolean) => {
      const { w, r, pick, at } = world(seed, 5);
      if (old) {
        const s = w.scheduling as unknown as Row, l = s.lifecycle as Row;
        s.lifecycle = new Old(w.prisma, l.audit as never, l.providers as never, l.bookingEmitter as never, l.access as never, l.openSlots as never);
      }
      expect(w.scheduling).toBeInstanceOf(SchedulingService);
      const said: unknown[] = [];
      for (let n = 0; n < 4; n++) {
        const kind = pick([ASK, INSTANT, SECOND_KIND, WELCOME, id(24)]), coach_id = r() < 0.1 ? id(5) : kind === SECOND_KIND ? SECOND : HEAD, start = at().toISOString();
        const body = { coach_id, session_type_id: r() < 0.05 ? undefined : kind, title: pick(['x', '   ', ' Talk ']), start_at: r() < 0.05 ? plus(start, 0).replace(':00.000Z', ':30.000Z') : start, end_at: plus(start, pick([30, 30, 30, 45])) };
        const dto = await new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }).transform(body, { type: 'body', metatype: RequestSessionDto });
        said.push(await w.scheduling.requestSession(w.actor(ANA), dto).then((s) => s, (e) => refusal(Promise.reject(e))));
      }
      for (const s of said as Row[]) { const c = String(s.code ?? s.status); if (!old) codes[c] = Number(codes[c] ?? 0) + 1; }
      return JSON.parse(JSON.stringify({ said, sessions: w.db.sessions, notices: w.notices, audits: w.audits, pings: w.pings })) as Row;
    };
    const [a, b, c] = [await run(true), await run(false), await run(true)];
    // Every leaf that differs, by its path. The old code against itself is the control.
    for (const p of leaves(a, b)) { const k = p.replace(/\d+/g, '#'); fields[k] = Number(fields[k] ?? 0) + 1; if (!/provider_idempotency_key$/.test(p)) diff.push([seed, p]); }
    for (const p of leaves(a, c)) { const k = p.replace(/\d+/g, '#'); control[k] = Number(control[k] ?? 0) + 1; }
  }
  // eslint-disable-next-line no-console
  console.log('LS-F3', JSON.stringify({ codes, fields, control, diff: diff.length, first: diff.slice(0, 8) }));
  // The old code against itself differs in the same fields: ids made from the random provider key.
  expect(fields).toEqual(control);
  expect(Object.keys(fields).filter((k) => !/provider_idempotency_key|idempotency_key|video_meeting_id|calendar_event_id|external_event_id|external_meeting_id/.test(k))).toEqual([]);
}, 240_000);
