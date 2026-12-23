// @ts-nocheck
/* LO lens: my own breaks of the changed lines; each must turn a named test red. Throwaway: never merged. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
const OFFER = 'src/scheduling/time-offer.ts';
const LIFE = 'src/scheduling/scheduling-session-lifecycle.service.ts';
const MSG = 'src/messaging/messaging.service.ts';
const ERR = 'src/filters/error-details.ts';
const SPECS = ['test/messaging/time-offer.spec.ts', 'test/scheduling-time-offer-booking.spec.ts'];
const M = [
  ['M01 the offer of any client', OFFER, '      client_id: clientId,\n      sender_id', '      sender_id'],
  ['M02 any length', OFFER, 'endOf(startAt, stored.duration_minutes).getTime() !== end.getTime()', 'false'],
  ['M03 the count of the mark is not held', OFFER, 'if (count !== 1) throw offerUnavailable();', 'void count;'],
  ['M04 no outer window behind the offer', LIFE, 'if (offer) assertWithinBookingWindow(start, now, OUTER_BOOKING_BOUNDS);', ''],
  ['M05 a kind made longer still reads open', OFFER, 'booked || calendar?.minutes !== minutes ?', 'booked ?'],
  ['M06 the starts of several offers not in order', OFFER, 'ahead: ahead.sort()', 'ahead'],
  ['M07 only the last offer sets the span', OFFER, '      ahead.push(...(kinds.get(kindOf(offer))?.ahead ?? []));\n', ''],
  ['M08 a welcome call ahead is not looked at', OFFER, 'type.is_welcome && (await hasWelcomeCallAhead(this.prisma, type.coach_id, clientId, now))', 'false'],
  ['M09 the zone of the coach for every reader', OFFER, 'zone ?? calendar.timezone', 'calendar.timezone'],
  ['M10 a neighbour counts as taken', OFFER, 'b.start_at < end && b.end_at > start', 'b.start_at <= end && b.end_at >= start'],
  ['M11 starts not put in order', OFFER, '.sort((a, b) => a - b)', ''],
  ['M12 a lapsed request answers the same tap', OFFER, ' || isLapsedRequest(session)', ''],
  ['M13 same tap answers for any start of the offer', OFFER, 'stored.booked.start_at !== startAt || !session', '!session'],
  ['M14 the ping goes to the chat of the sender', LIFE, 'coachId: offer.chat_coach_id, clientId', 'coachId: dto.coach_id, clientId'],
  ['M15 end of a moved session from the stored start', OFFER, 'end_at: session?.end_at.toISOString() ?? end(booked.start_at)', 'end_at: end(booked.start_at)'],
  ['M16 a second coach is always bookable in the view', OFFER, 'if (!bookable.includes(kind.coach_id)) return;', ''],
  ['M17 a coach who stopped breaks the page', OFFER, 'err instanceof BadRequestException || err instanceof NotFoundException', 'err instanceof BadRequestException'],
  ['M18 the refused start is not let through', ERR, '  SLOT_UNAVAILABLE: OFFERED_START,\n', ''],
  ['M19 the key before the block', MSG, "if (await this.isEitherSideBlocked(caller.id, clientId)) {", "if (!(await this.earlierSend(thread, caller.id, input.client_message_id)) && (await this.isEitherSideBlocked(caller.id, clientId))) {"],
  ['M20 the mark does not check the kind of card', OFFER, 'message_id: offer.message_id, card_type: TIME_OFFER_CARD_TYPE', 'message_id: offer.message_id'],
  ['M21 a block with the head coach is not looked at', OFFER, '      coach: notInBlockWith(clientId),\n', ''],
  ['M22 cancel notice shown when nothing is open', OFFER, "open && states.includes('open') ? open.cancelNoticeHours", 'open ? open.cancelNoticeHours'],
  ['M23 the limit of three requests binds an offer', LIFE, 'if (!type.auto_approve && !offer) {', 'if (!type.auto_approve) {'],
  ['M24 no title of the kind', LIFE, '(!offer && dto.title.trim().slice(0, 200)) || type.name', 'dto.title.trim().slice(0, 200) || type.name'],
];
const out = [];
afterAll(() => process.stdout.write(`\nLOMUT-BEGIN\n${out.join('\n')}\nLOMUT-END\n`));
const run = (specs) => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...specs], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const text = `${r.stdout}\n${r.stderr}`;
  return { status: r.status, ts: /error TS|TS\d{4}:/.test(text), red: [...new Set([...text.matchAll(/^\s*● (.*)$/gm)].map((m) => m[1]))] };
};
it('clean tree is green', () => {
  const r = run(SPECS);
  out.push(`clean status=${r.status}`);
  expect(r.status).toBe(0);
}, 300000);
it.each(M)('%s', (name, file, from, to) => {
  const src = fs.readFileSync(file, 'utf8');
  expect(src.split(from)).toHaveLength(2);
  fs.writeFileSync(file, src.replace(from, () => to));
  let r;
  try { r = run(SPECS); } finally { fs.writeFileSync(file, src); }
  out.push(`${name}: ${r.status === 0 ? 'STAYED GREEN' : r.ts ? 'TYPE ERROR' : 'red'} (${r.red.length}) ${r.red.slice(0, 2).join(' || ')}`);
  expect([r.status !== 0, r.ts]).toEqual([true, false]);
}, 300000);
