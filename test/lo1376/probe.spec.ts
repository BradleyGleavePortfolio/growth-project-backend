// @ts-nocheck
/* LO lens probe for growth-project-backend#1376. Throwaway: never merged. */
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import {
  ANA, ASK, BEN, HEAD, INSTANT, NOW, SECOND, SECOND_KIND, THU_18Z, FRI_16Z, TUE_10, WELCOME,
  id, offerWorld, onMonday, plus, refusal, statesOf, viewOf, type OfferWorld, type Row,
} from '../utils/time-offer-world';

const log: string[] = [];
const say = (s: string) => log.push(s);
beforeEach(() => { onMonday(); process.env.FEATURE_MESSAGING_CORE_V2 = 'true'; });
afterEach(() => jest.useRealTimers());
afterAll(() => process.stdout.write(`\nLOPROBE-BEGIN\n${log.join('\n')}\nLOPROBE-END\n`));

const at = (start: string, m = 30) => ({ start_at: new Date(start), end_at: new Date(plus(start, m)) });
const listed = async (w: OfferWorld, who: string, from: string, to: string, kind = ASK) => {
  const svc: SchedulingService = w.scheduling;
  const p = await svc.getOpenSlots(w.actor(who), HEAD, { from, to, session_type_id: kind });
  return p.slots.map((s) => s.start_at);
};

it('P1a a neighbour booking moves the list: the card says open, the Calendar list holds the start', async () => {
  const w = offerWorld();
  const sent = await w.send([TUE_10]);
  w.db.addSession({ id: id(90), coach_id: HEAD, status: 'scheduled', ...at(plus(TUE_10, -60), 45) });
  const list = await listed(w, ANA, NOW.toISOString(), plus(NOW.toISOString(), 14 * 1440));
  say(`P1a state=${statesOf(await w.read(sent))} listed=${list.includes(TUE_10)} near=${list.filter((s) => s.startsWith('2026-10-06T1')).slice(0, 4)}`);
  expect(statesOf(await w.read(sent))).toEqual(['open']);
  expect(list).toContain(TUE_10);
});

it('P1b a time of today: the Calendar list of the client holds the start', async () => {
  const w = offerWorld();
  jest.setSystemTime(new Date('2026-10-05T17:00:00.000Z')); // 10:00
  const coachSees = await listed(w, HEAD, '2026-10-05T17:00:00.000Z', plus('2026-10-05T17:00:00.000Z', 1440));
  const pick = coachSees.find((s) => s >= '2026-10-05T21:00:00.000Z') ?? '';
  const sent = await w.send([pick]);
  jest.setSystemTime(new Date('2026-10-05T18:12:00.000Z')); // the client opens Calendar at 11:12
  const list = await listed(w, ANA, '2026-10-05T18:12:00.000Z', plus('2026-10-05T18:12:00.000Z', 14 * 1440));
  say(`P1b pick=${pick} state=${statesOf(await w.read(sent))} listed=${list.includes(pick)} today=${list.slice(0, 4)}`);
  expect(statesOf(await w.read(sent))).toEqual(['open']);
  expect(list).toContain(pick);
});

it('P2 a welcome request that ran out a moment ago: view and booking say the same', async () => {
  const w = offerWorld();
  const sent = await w.send([TUE_10], { session_type_id: WELCOME });
  w.db.addSession({ id: id(91), coach_id: HEAD, client_id: ANA, session_type_id: WELCOME, status: 'requested', request_expires_at: new Date(NOW.getTime() - 60_000), ...at(THU_18Z) });
  const state = statesOf(await w.read(sent));
  const again = await refusal(w.send([FRI_16Z], { session_type_id: WELCOME })).catch((e) => ({ code: `sent (${e.message})` }));
  const booked = await w.book(sent, TUE_10).then((s) => s.status, (e) => e.response?.code);
  say(`P2 state=${state} offerAgain=${again.code} booking=${booked}`);
  expect([state[0] === 'open', booked]).toEqual([true, 'scheduled']);
});

it('P3 the client is in a block with the head coach, the second coach offers', async () => {
  const w = offerWorld();
  w.db.blocks = [{ blocker_id: ANA, blocked_id: HEAD }];
  const sent = await w.send([TUE_10], { session_type_id: SECOND_KIND }, SECOND);
  const mine = await w.coach.listThread(w.req(SECOND), ANA, {});
  const code = await w.book(sent, TUE_10).then((s) => s.status, (e) => e.response?.code);
  say(`P3 sent=${!!sent.id} secondCoachReads=${statesOf({ ...mine[0] })} booking=${code}`);
  expect(code === 'scheduled').toBe(statesOf({ ...mine[0] })[0] === 'open');
});

it('P4 the sentences of a tap that is refused', async () => {
  const cases: Array<[string, (w: OfferWorld) => unknown]> = [
    ['one hour after the start', () => jest.setSystemTime(new Date(plus(TUE_10, 60)))],
    ['a day after the start', () => jest.setSystemTime(new Date(plus(TUE_10, 1440)))],
    ['three minutes before', () => jest.setSystemTime(new Date(plus(TUE_10, -3)))],
    ['taken by another client', (w) => w.db.addSession({ id: id(90), coach_id: HEAD, client_id: BEN, status: 'scheduled', ...at(TUE_10) })],
    ['asked for by the same client in Calendar', (w) => w.book({ card: null }, TUE_10, { coach_id: HEAD, session_type_id: ASK, end_at: plus(TUE_10, 30), offer_message_id: undefined })],
    ['day off', (w) => w.db.addOverride({ coach_id: HEAD, date: '2026-10-06', kind: 'holiday', start_minute: null, end_minute: null })],
    ['kind made longer', (w) => w.db.sessionType.update({ where: { id: ASK }, data: { duration_minutes: 45 } })],
    ['kind closed', (w) => w.db.sessionType.update({ where: { id: ASK }, data: { archived_at: NOW } })],
  ];
  for (const [what, change] of cases) {
    onMonday();
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    await change(w);
    const r = await refusal(w.book(sent, TUE_10));
    say(`P4 ${what}: state=${statesOf(await w.read(sent))} ${r.status} ${r.code} "${r.message}"`);
  }
});

it('P5 the walk: coach in Los Angeles, client in Tokyo, a kind that waits for a yes', async () => {
  const w = offerWorld();
  w.db.suppliedZones.set(ANA, 'Asia/Tokyo');
  const sent = await w.send([TUE_10, THU_18Z, FRI_16Z]);
  say(`P5 line:\n${sent.body}`);
  w.notices.length = 0;
  const s = await w.book(sent, THU_18Z);
  say(`P5 booked status=${s.status} title=${s.title} notices:\n${w.notices.map((n) => `  ${n.user_id === ANA ? 'client' : 'coach'}: ${n.title}: ${n.body}`).join('\n')}`);
  say(`P5 after booking, both read: ${statesOf(await w.read(sent))} ${JSON.stringify(viewOf(await w.read(sent)).booked)}`);
  say(`P5 line after booking unchanged: ${(await w.read(sent)).body === sent.body}`);
  for (const t of [TUE_10, FRI_16Z]) say(`P5 another time: ${JSON.stringify(await refusal(w.book(sent, t)))}`);
  const list = await listed(w, ANA, NOW.toISOString(), plus(NOW.toISOString(), 14 * 1440));
  say(`P5 the other two still stand in Calendar: ${list.includes(TUE_10)} ${list.includes(FRI_16Z)}; the booked one: ${list.includes(THU_18Z)}`);
  w.notices.length = 0;
  jest.setSystemTime(new Date(plus(NOW.toISOString(), 5)));
  const moved = await w.scheduling.rescheduleSession(w.actor(ANA), s.id, { start_at: FRI_16Z, end_at: plus(FRI_16Z, 30) });
  say(`P5 moved by the client: ${moved.status}; view ${JSON.stringify(viewOf(await w.read(sent)).booked)}; notices ${w.notices.map((n) => n.body)}`);
  const again = await w.book(sent, THU_18Z);
  say(`P5 same tap after the move: asked ${THU_18Z}, answer ${again.status} ${new Date(again.start_at).toISOString()}`);
  await w.scheduling.approveSession(w.actor(HEAD), s.id);
  say(`P5 approved: ${JSON.stringify(viewOf(await w.read(sent)).booked)}`);
  const back = await w.scheduling.rescheduleSession(w.actor(HEAD), s.id, { start_at: TUE_10, end_at: plus(TUE_10, 30) });
  say(`P5 moved by the coach: ${back.status}; view ${JSON.stringify(viewOf(await w.read(sent)).booked)} states ${statesOf(await w.read(sent))}`);
  await w.scheduling.cancelSession(w.actor(ANA), s.id, {});
  say(`P5 canceled: ${JSON.stringify(viewOf(await w.read(sent)).booked)}`);
  say(`P5 tap after cancel: ${JSON.stringify(await refusal(w.book(sent, THU_18Z)))}`);
  const next = await w.send([TUE_10]);
  expect(statesOf(next)).toEqual(['open']);
  const s2 = await w.book(next, TUE_10);
  expect(s2.status).toBe('scheduled');
  const thread = await w.messaging.resolveThreadForCoach(HEAD, ANA);
  await w.actions.delete(thread, String(next.id));
  const gone = await w.read(next);
  say(`P5 deleted: body=${gone.body} card=${gone.card} session=${w.db.sessions.find((x) => x.id === s2.id)?.status}`);
  say(`P5 same tap after delete: ${JSON.stringify(await refusal(w.book(next, TUE_10)))}`);
});

it('P6 null or empty offer_message_id', async () => {
  const w = offerWorld();
  const sent = await w.send([TUE_10, THU_18Z]);
  const n = await w.book(sent, TUE_10, { offer_message_id: null });
  say(`P6 null: ${n.status} "${n.title}"`);
  expect(n.status).toBe('requested');
  expect(await refusal(w.book(sent, THU_18Z, { offer_message_id: '' }))).toMatchObject({ status: 400 });
});

it('P7 the readable line, year change and many zones, and one time', async () => {
  for (const zone of ['Asia/Kolkata', 'Europe/London', 'Australia/Lord_Howe', 'America/St_Johns', 'Pacific/Kiritimati']) {
    const w = offerWorld();
    w.db.suppliedZones.set(ANA, zone);
    say(`P7 ${zone}: ${String((await w.send([THU_18Z])).body).replace(/\n/g, ' | ')}`);
  }
});

it('P8 the instant kind, by the second client of the same offer time', async () => {
  const w = offerWorld();
  const a = await w.send([TUE_10], { session_type_id: INSTANT });
  const b = await w.send([TUE_10], { session_type_id: INSTANT }, HEAD, BEN);
  await w.book(a, TUE_10);
  expect(statesOf(await w.read(b, BEN))).toEqual(['gone']);
  const r = await refusal(w.book(b, TUE_10, {}, BEN));
  say(`P8 ${r.code} "${r.message}"`);
  expect(r.code).toBe('SLOT_TAKEN');
});
export type { Row };
