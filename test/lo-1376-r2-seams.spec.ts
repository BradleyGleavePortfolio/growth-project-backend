/** LO lens, round 2 of #1376: the offered times beside what main brought (coach's calendar, recap). */
import 'reflect-metadata';
import { SaveSessionRecapDto } from '../src/scheduling/dto/scheduling.dto';
import {
  ANA,
  ASK,
  FRI_16Z,
  HEAD,
  THU_18Z,
  TUE_10,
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

const WEEK = { from: '2026-10-06T07:00:00.000Z', to: '2026-10-10T07:00:00.000Z' };
const calendar = (w: OfferWorld) => w.scheduling.getMyCalendar(w.actor(HEAD), WEEK);
const holds = (s: { start_at: string; end_at: string }, start: string) =>
  s.start_at <= start && s.end_at >= plus(start, 30);
const note = 'Dentist, private';

it('the calendar of the coach and the offer agree on every half hour of four days', async () => {
  const w = offerWorld();
  const coach = w.db.users.find((u) => u.id === HEAD);
  Object.assign(coach?.coach_profile ?? {}, { buffer_before_minutes: 15 });
  w.db.addOverride({
    coach_id: HEAD,
    date: '2026-10-07',
    kind: 'block',
    start_minute: 600,
    end_minute: 720,
  });
  Object.assign(w.db.overrides[0], { note });
  w.db.addSession({
    id: 'held',
    coach_id: HEAD,
    client_id: ANA,
    session_type_id: ASK,
    status: 'scheduled',
    start_at: new Date(THU_18Z),
    end_at: new Date(plus(THU_18Z, 30)),
  });
  const { stretches } = await calendar(w);
  expect(stretches.some((s) => s.note === note)).toBe(true);
  const open: string[] = [];
  const taken: string[] = [];
  for (let start = WEEK.from; start < WEEK.to; start = plus(start, 30)) {
    if (stretches.some((s) => s.kind === 'open' && holds(s, start))) open.push(start);
    try {
      const sent = await w.send([start]);
      expect(JSON.stringify(sent)).not.toContain('Dentist');
      taken.push(start);
    } catch (err) {
      const no = await refusal(Promise.reject(err));
      expect([no.status, no.details]).toEqual([409, { start_at: start }]);
      expect(JSON.stringify(no)).not.toContain('Dentist');
    }
  }
  expect(taken).toEqual(open);
  expect(open.length).toBeGreaterThan(40);
});

it('an offer holds nothing until it is booked; then the calendar shows the session in its place', async () => {
  const w = offerWorld();
  const sent = await w.send([TUE_10, THU_18Z, FRI_16Z]);
  const before = await calendar(w);
  expect(before.sessions).toEqual([]);
  for (const t of [TUE_10, THU_18Z, FRI_16Z]) {
    expect(before.stretches.filter((s) => s.kind === 'open' && holds(s, t))).toHaveLength(1);
  }
  const session = await w.book(sent, THU_18Z);
  const after = await calendar(w);
  expect(after.sessions.map((s) => [s.id, s.status, s.title])).toEqual([
    [session.id, 'scheduled', 'Video check-in'],
  ]);
  expect(after.stretches.some((s) => s.start_at < plus(THU_18Z, 30) && s.end_at > THU_18Z)).toBe(
    false,
  );
});

it('a recap on a session that came from an offer: the chat says completed and never the words', async () => {
  const w = offerWorld();
  const sent = await w.send([TUE_10, THU_18Z]);
  const session = await w.book(sent, TUE_10);
  jest.setSystemTime(new Date(plus(TUE_10, 60)));
  await w.scheduling.completeSession(w.actor(HEAD), session.id, {});
  const dto = Object.assign(new SaveSessionRecapDto(), { recap: 'Keep the elbows in.' });
  const saved = await w.scheduling.saveRecap(w.actor(HEAD), session.id, dto);
  expect(saved.status).toBe('completed');
  const message: Row = await w.read(sent);
  expect(viewOf(message).booked).toMatchObject({ session_id: session.id, status: 'completed' });
  expect(statesOf(message)).toEqual(['past', 'gone']);
  expect(JSON.stringify(message)).not.toContain('elbows');
  for (const t of [TUE_10, THU_18Z]) {
    expect(await refusal(w.book(sent, t))).toMatchObject({ status: 409, code: 'OFFER_UNAVAILABLE' });
  }
  expect(w.db.sessions).toHaveLength(1);
});
