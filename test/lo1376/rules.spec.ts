// @ts-nocheck
/* LO lens: my own cases for a used key and for a caller who cannot be booked with. Throwaway: never merged. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import {
  ANA, BEN, CAM, HEAD, SECOND, EARLIER, SEATLESS, OTHER, OWNER, OWNED, ASK, SECOND_KIND, OTHER_KIND, SEATLESS_KIND, OWNER_KIND, CLOSED,
  NOW, THU_18Z, TUE_10, FRI_16Z, id, offerWorld, onMonday, plus, refusal, statesOf, viewOf,
} from '../utils/time-offer-world';
beforeEach(() => { onMonday(); process.env.FEATURE_MESSAGING_CORE_V2 = 'true'; });
afterEach(() => jest.useRealTimers());
const out = [];
afterAll(() => process.stdout.write(`\nLORULES-BEGIN\n${out.join('\n')}\nLORULES-END\n`));
const stored = (w) => JSON.stringify([w.db.cards.length, w.notices.length, w.audits.length, w.pings.length, w.pushes.mock.calls.length]);

it.each([
  ['booked', (w, m) => w.book(m, THU_18Z)],
  ['booked and canceled', async (w, m) => { const s = await w.book(m, THU_18Z); await w.scheduling.cancelSession(w.actor(ANA), s.id, {}); }],
  ['taken by another', (w) => w.db.addSession({ id: id(90), coach_id: HEAD, client_id: BEN, status: 'scheduled', start_at: new Date(TUE_10), end_at: new Date(plus(TUE_10, 30)) })],
  ['past', () => jest.setSystemTime(new Date(plus(FRI_16Z, 600)))],
  ['kind closed', (w) => w.db.sessionType.update({ where: { id: ASK }, data: { archived_at: NOW } })],
])('the key again when the times are %s: the first message, nothing sent', async (what, change) => {
  const w = offerWorld();
  const key = w.newKey();
  const first = await w.send([TUE_10, THU_18Z], { client_message_id: key });
  await change(w, first);
  const before = stored(w);
  const again = await w.send([TUE_10, THU_18Z], { client_message_id: key });
  expect([again.id, again.body]).toEqual([first.id, first.body]);
  expect(stored(w)).toBe(before);
  expect(JSON.stringify(again.card)).toBe(JSON.stringify((await w.read(first)).card));
  out.push(`key again, ${what}: same message, ${statesOf(again)}`);
});

it.each([
  ['the coach of nobody here', OTHER, ANA, OTHER_KIND], ['a second coach without a seat', SEATLESS, BEN, SEATLESS_KIND],
  ['an older delegation', EARLIER, ANA, SECOND_KIND], ['the owner to a client of a coach', OWNER, ANA, OWNER_KIND],
  ['a client', ANA, BEN, ASK], ['a client to self', ANA, ANA, ASK], ['the kind of another coach', HEAD, ANA, SECOND_KIND], ['a closed kind', HEAD, ANA, CLOSED],
])('%s sends nothing', async (what, who, to, kind) => {
  const w = offerWorld();
  const before = stored(w);
  const r = await refusal(w.send([TUE_10], { session_type_id: kind }, who, to));
  expect(stored(w)).toBe(before);
  out.push(`${what}: ${r.status} ${r.code}`);
});

const OFFER = 'src/scheduling/time-offer.ts';
const MSG = 'src/messaging/messaging.service.ts';
it.each([
  ['M25 any caller may offer', OFFER, '    if (!bookable.includes(caller.id)) {', '    if (!bookable) {'],
  ['M26 a used key is checked against the calendar first', MSG, '    let sent = await this.earlierSend(thread, caller.id, key);\n', '    await this.timeOffers.prepare(caller, thread, input);\n    let sent = await this.earlierSend(thread, caller.id, key);\n'],
  ['M27 no block check', MSG, '    if (await this.isEitherSideBlocked(caller.id, clientId)) {\n      throw new ForbiddenException({\n        error: \'BLOCKED\',\n        message: \'Messages cannot be sent to blocked users\',\n      });\n    }\n    const key', '    const key'],
])('%s', (name, file, from, to) => {
  const src = fs.readFileSync(file, 'utf8');
  expect(src.split(from)).toHaveLength(2);
  fs.writeFileSync(file, src.replace(from, () => to));
  let r;
  try { r = spawnSync('npx', ['jest', '--ci', '--runInBand', 'test/messaging/time-offer.spec.ts', 'test/scheduling-time-offer-booking.spec.ts'], { encoding: 'utf8', maxBuffer: 1 << 28 }); } finally { fs.writeFileSync(file, src); }
  const text = `${r.stdout}\n${r.stderr}`;
  const red = [...new Set([...text.matchAll(/^\s*● (.*)$/gm)].map((m) => m[1]))];
  out.push(`${name}: ${r.status === 0 ? 'STAYED GREEN' : /error TS|TS\d{4}:/.test(text) ? 'TYPE ERROR' : 'red'} (${red.length}) ${red.slice(0, 2).join(' || ')}`);
  expect(r.status).not.toBe(0);
}, 300000);
