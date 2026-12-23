// @ts-nocheck
/* LO lens: what the view calls open, a booking of that moment accepts, and the other way round. 900 random calendars. */
import {
  ANA, ASK, BEN, HEAD, INSTANT, NOW, SECOND, SECOND_KIND, WELCOME,
  id, offerWorld, onMonday, plus, statesOf, viewOf, type OfferWorld, type Row,
} from '../utils/time-offer-world';

const rng = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
beforeEach(onMonday);
afterEach(() => jest.useRealTimers());

it('900 random calendars: state and booking agree on every time', async () => {
  const seen: Record<string, number> = {};
  const every: string[] = [];
  const wrong: string[] = [];
  const ZONES = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Asia/Tokyo'];
  for (let seed = 1; seed <= 900; seed++) {
    const r = rng(seed * 7919);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const base = new Date(pick(['2026-10-05T15:00:00.000Z', '2026-10-23T15:00:00.000Z', '2026-10-30T02:00:00.000Z', '2027-03-12T18:00:00.000Z']));
    jest.setSystemTime(base);
    const w = offerWorld();
    const who = r() < 0.75 ? HEAD : SECOND;
    const kind = who === HEAD ? pick([ASK, INSTANT, WELCOME]) : SECOND_KIND;
    const zone = pick(ZONES);
    w.db.coachZones.set(who, zone);
    const coach = w.db.users.find((u) => u.id === who);
    Object.assign(coach?.coach_profile ?? {}, { timezone: zone });
    w.db.availability = [];
    for (let d = 0; d < 7; d++) w.db.addWindow(who, d, 0, 1440);
    const starts = new Set<string>();
    const start = () => new Date(Math.ceil(base.getTime() / 900_000) * 900_000 + 900_000 * (1 + Math.floor(r() * 96 * 9))).toISOString();
    const offers: Row[] = [];
    for (let k = 0; k < 1 + Math.floor(r() * 3); k++) {
      starts.clear();
      while (starts.size < 1 + Math.floor(r() * 3)) starts.add(start());
      offers.push(await w.send([...starts], { session_type_id: kind }, who));
    }
    const all = offers.flatMap((o) => (viewOf(o).times as Row[]).map((t) => String(t.start_at)));
    // Now the coach's calendar changes.
    const opt = (k: string, v: number) => r() < 0.4 && Object.assign(coach?.coach_profile ?? {}, { [k]: v });
    opt('booking_min_notice_minutes', pick([5, 60, 1440, 4320]));
    opt('booking_window_days', pick([1, 3, 7, 60]));
    opt('booking_buffer_before_min', pick([5, 15, 60]));
    opt('booking_buffer_after_min', pick([5, 15, 60]));
    opt('booking_daily_max', pick([1, 2, 3]));
    if (r() < 0.6) {
      w.db.availability = [];
      for (let d = 0; d < 7; d++) if (r() < 0.8) w.db.addWindow(who, d, 60 * Math.floor(r() * 10), 60 * (12 + Math.floor(r() * 12)), r() < 0.2 ? id(99) : r() < 0.2 ? kind : null);
    }
    for (let k = 0; k < Math.floor(r() * 5); k++) {
      const near = plus(pick(all), 15 * (Math.floor(r() * 25) - 12));
      const status = pick(['scheduled', 'requested', 'canceled', 'requested', 'pending_provider']);
      const m = pick([15, 30, 45, 60]);
      const clash = w.db.sessions.some((s) => (s.start_at as Date) < new Date(plus(near, m)) && (s.end_at as Date) > new Date(near));
      if (clash) continue;
      w.db.addSession({
        id: id(300 + k), coach_id: who, client_id: pick([ANA, BEN]), session_type_id: pick([ASK, INSTANT]), status,
        start_at: new Date(near), end_at: new Date(plus(near, m)),
        request_expires_at: status === 'requested' ? new Date(base.getTime() + (r() < 0.5 ? 1 : 1e4) * 3_600_000) : null,
      });
    }
    for (let k = 0; k < Math.floor(r() * 3); k++) {
      const type = pick(['holiday', 'block', 'extra'] as const);
      const whole = type !== 'extra' && r() < 0.5;
      const from = 60 * Math.floor(r() * 20);
      w.db.addOverride({ coach_id: who, date: pick(all).slice(0, 10), kind: type, start_minute: whole ? null : from, end_minute: whole ? null : from + 60 * (1 + Math.floor(r() * 4)) });
    }
    if (r() < 0.05) await w.db.sessionType.update({ where: { id: kind }, data: { archived_at: base } });
    if (r() < 0.05) await w.db.sessionType.update({ where: { id: kind }, data: { duration_minutes: 45 } });
    jest.setSystemTime(new Date(base.getTime() + pick([1, 90, 1500, 5000, 9000]) * 60_000));
    for (const o of offers) {
      const read = await w.read(o);
      const states = statesOf(read);
      const times = (viewOf(read).times as Row[]).map((t) => String(t.start_at));
      for (let i = 0; i < times.length; i++) {
        const kept = [w.db.sessions.map((s) => ({ ...s })), w.db.cards.map((c) => ({ ...c }))];
        const got = await w.book(o, times[i]).then((s) => s.status as string, (e) => String(e.response?.code ?? e));
        [w.db.sessions, w.db.cards] = kept;
        seen[`${states[i]}/${got}`] = (seen[`${states[i]}/${got}`] ?? 0) + 1;
        every.push(`${seed} ${times[i]} ${states[i]} ${got}`);
        if ((states[i] === 'open') !== (got === 'scheduled')) wrong.push(`seed ${seed} ${times[i]} ${states[i]} ${got}`);
      }
    }
  }
  process.stdout.write(`\nLOFUZZ-BEGIN\n${JSON.stringify(seen, null, 1)}\n${wrong.slice(0, 20).join('\n')}\nwrong=${wrong.length} hash=${require('crypto').createHash('sha256').update(every.join('\n')).digest('hex')}\nLOFUZZ-END\n`);
  expect(wrong).toEqual([]);
}, 600_000);
export { NOW, type OfferWorld };
