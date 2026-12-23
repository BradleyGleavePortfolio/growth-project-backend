// @ts-nocheck
/* LO lens: a booking without offer_message_id answers as the service of main 49e76621 does, to the byte. */
import { SchedulingSessionLifecycleService as Main } from '../../src/scheduling/lo-main-lifecycle.service';
import {
  ANA, ASK, BEN, HEAD, INSTANT, NOW, OWNED, OWNER, SECOND, SECOND_KIND, THU_18Z, TUE_10, WELCOME, CLOSED, OTHER, OTHER_KIND,
  id, offerWorld, onMonday, plus, type OfferWorld, type Row,
} from '../utils/time-offer-world';

beforeEach(onMonday);
afterEach(() => jest.useRealTimers());
const swap = (w: OfferWorld) => {
  const head = Reflect.get(w.scheduling, 'lifecycle');
  const old = Object.assign(Object.create(Main.prototype), head);
  Reflect.set(w.scheduling, 'lifecycle', old);
};
const cases: Array<[string, Row, string?, ((w: OfferWorld) => unknown)?]> = [
  ['ask', {}], ['instant', { session_type_id: INSTANT }], ['welcome', { session_type_id: WELCOME }],
  ['no title', { title: '   ' }], ['long title', { title: 'x'.repeat(240) }],
  ['second coach', { coach_id: SECOND, session_type_id: SECOND_KIND }], ['other coach', { coach_id: OTHER, session_type_id: OTHER_KIND }],
  ['closed kind', { session_type_id: CLOSED }], ['no kind', { session_type_id: undefined }],
  ['past', { start_at: plus(NOW.toISOString(), -60), end_at: plus(NOW.toISOString(), -30) }],
  ['four minutes', { start_at: plus(NOW.toISOString(), 4), end_at: plus(NOW.toISOString(), 34) }],
  ['five minutes', { start_at: plus(NOW.toISOString(), 65), end_at: plus(NOW.toISOString(), 95) }],
  ['130 days', { start_at: plus(TUE_10, 130 * 1440), end_at: plus(TUE_10, 130 * 1440 + 30) }],
  ['400 days', { start_at: plus(TUE_10, 400 * 1440), end_at: plus(TUE_10, 400 * 1440 + 30) }],
  ['wrong length', { end_at: plus(TUE_10, 45) }], ['seconds', { start_at: '2026-10-06T17:00:30.000Z' }],
  ['end first', { end_at: plus(TUE_10, -30) }], ['outside', { start_at: plus(TUE_10, -240), end_at: plus(TUE_10, -210) }],
  ['a coach', {}, HEAD], ['an owner', {}, OWNER], ['client of the owner', { coach_id: OWNER }, OWNED],
  ['taken', {}, ANA, (w) => w.db.addSession({ id: id(90), coach_id: HEAD, client_id: BEN, status: 'scheduled', start_at: new Date(TUE_10), end_at: new Date(plus(TUE_10, 30)) })],
  ['lapsed there', {}, ANA, (w) => w.db.addSession({ id: id(90), coach_id: HEAD, client_id: BEN, status: 'requested', request_expires_at: NOW, start_at: new Date(TUE_10), end_at: new Date(plus(TUE_10, 30)) })],
  ['three open', {}, ANA, (w) => { for (let n = 0; n < 3; n++) w.db.addSession({ id: id(91 + n), coach_id: HEAD, client_id: ANA, status: 'requested', start_at: new Date(plus(THU_18Z, n * 60)), end_at: new Date(plus(THU_18Z, n * 60 + 30)) }); }],
  ['welcome there', { session_type_id: WELCOME }, ANA, (w) => w.db.addSession({ id: id(91), coach_id: HEAD, client_id: ANA, session_type_id: WELCOME, status: 'scheduled', start_at: new Date(THU_18Z), end_at: new Date(plus(THU_18Z, 30)) })],
  ['notice', {}, ANA, (w) => Object.assign(w.db.users.find((u) => u.id === HEAD)?.coach_profile ?? {}, { booking_min_notice_minutes: 4320 })],
  ['full day', {}, ANA, (w) => { Object.assign(w.db.users.find((u) => u.id === HEAD)?.coach_profile ?? {}, { booking_daily_max: 1 }); w.db.addSession({ id: id(91), coach_id: HEAD, client_id: BEN, status: 'scheduled', start_at: new Date(plus(TUE_10, 120)), end_at: new Date(plus(TUE_10, 150)) }); }],
];
const strip = (s: string) => s.replace(/"(id|targetId|sessionId|session_id|entity_id)":"[^"]*"/g, '"$1":"-"').replace(/sessions\/[\w-]+/g, 'sessions/-').replace(/sess-\d+-[0-9a-f]{8}-[0-9a-f-]{27}/g, 'sess-uuid');
const run = async (old: boolean, [, more, who = ANA, before]: (typeof cases)[number], again = false) => {
  onMonday();
  const w = offerWorld();
  if (old) swap(w);
  await before?.(w);
  w.db.reads = [];
  const body = { coach_id: HEAD, session_type_id: ASK, title: 'Typed by the phone', start_at: TUE_10, end_at: plus(TUE_10, 30), ...more };
  const one = () => w.scheduling.requestSession(w.actor(who), body as never).then((ok) => ({ ok }), (e) => ({ refused: [e.status, e.response] }));
  const answers = [await one()];
  if (again) answers.push(await one());
  return strip(JSON.stringify({ answers, notices: w.notices, audits: w.audits, pings: w.pings, sessions: w.db.sessions, reads: w.db.reads }));
};
it.each(cases)('%s: the same answer, notices, audit rows, pings, rows and reads', async (...c) => {
  const [a, b] = [await run(true, c), await run(false, c)];
  expect(b).toBe(a);
  const [a2, b2] = [await run(true, c, true), await run(false, c, true)];
  expect(b2).toBe(a2);
  process.stdout.write(`\nLOSAME ${c[0]}: ${b.slice(0, 120)}\n`);
});
