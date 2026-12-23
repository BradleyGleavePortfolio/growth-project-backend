/** LS lens, round 2 of #1376: the seams with what main brought (COACH-WEEK-BE, CLIENT-FOLLOWS-BE). Never merge. */
import { TimeOffersService } from '../src/scheduling/time-offer';
import {
  ANA,
  ASK,
  FRI_16Z,
  HEAD,
  INSTANT,
  SECOND,
  SECOND_KIND,
  THU_18Z,
  TUE_10,
  WELCOME,
  id,
  offerWorld,
  onMonday,
  plus,
  refusal,
  statesOf,
  viewOf,
  type OfferWorld,
  type Row,
} from './utils/time-offer-world';

beforeEach(onMonday);
afterEach(() => jest.useRealTimers());

const HALF = 30 * 60_000;
const options = (w: OfferWorld, set: Row) =>
  Object.assign(w.db.users.find((u) => u.id === HEAD)?.coach_profile ?? {}, set);
let n = 200;
const busy = (w: OfferWorld, start: string, minutes = 30, more: Row = {}) =>
  w.db.addSession({
    id: id(++n),
    coach_id: HEAD,
    client_id: ANA,
    status: 'scheduled',
    start_at: new Date(start),
    end_at: new Date(plus(start, minutes)),
    ...more,
  });
const calendar = (w: OfferWorld, from: string, to: string, who = HEAD) =>
  w.scheduling.getMyCalendar(w.actor(who), { from, to });

/** Every half hour of the range: does the coach's calendar say open exactly where an offer is taken? */
async function compare(w: OfferWorld, from: string, to: string) {
  const { stretches } = await calendar(w, from, to);
  const open = stretches
    .filter((s) => s.kind === 'open')
    .map((s) => [Date.parse(s.start_at), Date.parse(s.end_at)]);
  const offers = new TimeOffersService(w.prisma);
  const chat = { coachId: HEAD, clientId: ANA };
  const wrong: string[] = [];
  let taken = 0;
  let refused = 0;
  for (let t = Date.parse(from); t + HALF <= Date.parse(to); t += HALF) {
    const start = new Date(t).toISOString();
    const codes: string[] = [];
    for (const session_type_id of [ASK, INSTANT]) {
      const input = { session_type_id, starts: [start] };
      try {
        await offers.prepare({ id: HEAD, role: 'coach' }, chat, input);
        codes.push('ok');
      } catch (err) {
        codes.push((await refusal(Promise.reject(err))).code);
      }
    }
    const says = open.some(([a, b]) => a <= t && t + HALF <= b);
    if (codes.includes('ok')) taken += 1;
    else refused += 1;
    if (says !== codes.includes('ok')) wrong.push(`${start} calendar open=${says} ${codes}`);
  }
  return { wrong, taken, refused };
}

describe('what the calendar of the coach calls open is what an offer takes', () => {
  const FROM = '2026-10-06T07:00:00.000Z';
  const TO = '2026-10-13T07:00:00.000Z';

  it.each<[string, (w: OfferWorld) => void]>([
    ['plain hours', () => undefined],
    [
      'sessions, a request that waits and one that lapsed',
      (w) => {
        busy(w, TUE_10);
        busy(w, '2026-10-07T18:15:00.000Z', 45, {
          status: 'requested',
          request_expires_at: new Date('2026-10-07T00:00:00Z'),
        });
        busy(w, THU_18Z, 30, {
          status: 'requested',
          request_expires_at: new Date('2026-10-05T01:00:00Z'),
        });
      },
    ],
    [
      'buffers and a daily maximum',
      (w) => {
        options(w, { buffer_before_minutes: 10, buffer_after_minutes: 5, daily_max_sessions: 2 });
        busy(w, TUE_10);
        busy(w, '2026-10-06T20:00:00.000Z');
        busy(w, FRI_16Z, 60);
      },
    ],
    [
      'time off, an extra day and hours of one kind only',
      (w) => {
        const o = { coach_id: HEAD, start_minute: null, end_minute: null };
        w.db.addOverride({ ...o, date: '2026-10-07', kind: 'holiday' });
        w.db.addOverride({
          ...o,
          date: '2026-10-08',
          kind: 'block',
          start_minute: 720,
          end_minute: 840,
        });
        w.db.addOverride({
          ...o,
          date: '2026-10-10',
          kind: 'extra',
          start_minute: 600,
          end_minute: 720,
        });
        w.db.addWindow(HEAD, 0, 600, 720, INSTANT);
      },
    ],
  ])('%s', async (_name, set) => {
    const w = offerWorld();
    set(w);
    const { wrong, taken, refused } = await compare(w, FROM, TO);
    expect(wrong).toEqual([]);
    expect(taken).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(100);
  });

  it.each([
    ['back', '2026-10-30T15:00:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-02T08:00:00.000Z'],
    ['on', '2027-03-12T15:00:00.000Z', '2027-03-14T07:00:00.000Z', '2027-03-15T07:00:00.000Z'],
  ])('the night the clocks go %s', async (_name, now, from, to) => {
    jest.setSystemTime(new Date(now));
    const w = offerWorld();
    w.db.addWindow(HEAD, 0, 0, 150);
    w.db.addWindow(HEAD, 0, 150, 360);
    const { wrong, taken } = await compare(w, from, to);
    expect(wrong).toEqual([]);
    expect(taken).toBeGreaterThan(8);
  });
});

describe('a session booked from an offer, in what main brought', () => {
  const DAY = ['2026-10-08T07:00:00.000Z', '2026-10-09T07:00:00.000Z'] as const;

  it('stands confirmed in the calendar of the coach who offered; the offered times left hold nothing', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z, FRI_16Z]);
    const before = await calendar(w, ...DAY);
    expect(before.sessions).toEqual([]);
    const booked = await w.book(sent, THU_18Z);
    const after = await calendar(w, ...DAY);
    expect(after.sessions).toEqual([
      expect.objectContaining({ id: booked.id, status: 'scheduled', title: 'Video check-in' }),
    ]);
    const over = after.stretches.filter(
      (s) => s.start_at < plus(THU_18Z, 30) && s.end_at > THU_18Z,
    );
    expect(over).toEqual([]);
    const friday = await calendar(w, '2026-10-09T07:00:00.000Z', '2026-10-10T07:00:00.000Z');
    expect(friday.sessions).toEqual([]);
    expect(JSON.stringify(after)).not.toContain('offer');
  });

  it('the calendar of a colleague who offered shows it, the head coach has it not', async () => {
    const w = offerWorld();
    const sent = await w.offer(SECOND, ANA, {
      session_type_id: SECOND_KIND,
      starts: [THU_18Z],
      client_message_id: w.newKey(),
    });
    const booked = await w.book(sent, THU_18Z);
    expect((await calendar(w, ...DAY, SECOND)).sessions.map((s) => s.id)).toEqual([booked.id]);
    expect((await calendar(w, ...DAY, HEAD)).sessions).toEqual([]);
  });

  it('a recap on it reaches no chat: the card says completed and nothing of the words', async () => {
    const w = offerWorld();
    const sent = await w.send([THU_18Z, FRI_16Z], { session_type_id: WELCOME });
    const booked = await w.book(sent, THU_18Z);
    const row = w.db.sessions.find((s) => s.id === booked.id);
    Object.assign(row ?? {}, { status: 'completed', coach_notes_md: 'Private words' });
    await w.scheduling.saveRecap(w.actor(HEAD), booked.id, { recap: 'Words of the recap' });
    expect(w.db.sessions.find((s) => s.id === booked.id)?.client_recap_md).toBe(
      'Words of the recap',
    );
    const chat = await w.read(sent);
    expect(viewOf(chat).booked).toEqual({
      session_id: booked.id,
      start_at: THU_18Z,
      end_at: plus(THU_18Z, 30),
      status: 'completed',
    });
    expect(statesOf(chat)).toEqual(['gone', 'gone']);
    expect(JSON.stringify(chat)).not.toMatch(/recap|Private/);
  });
});
