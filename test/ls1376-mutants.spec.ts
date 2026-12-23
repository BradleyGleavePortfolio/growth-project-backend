/** Review of #1376: breaks of the reviewer's own on the changed lines; each must turn a named test red. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';

const T = 'src/scheduling/time-offer.ts', L = 'src/scheduling/scheduling-session-lifecycle.service.ts', M = 'src/messaging/messaging.service.ts', A = 'src/messaging/message-actions.service.ts', E = 'src/filters/error-details.ts';
const BREAKS: Array<[string, string, string, string]> = [
  ['any client', T, '      client_id: clientId,\n      sender_id: dto.coach_id,', '      sender_id: dto.coach_id,'],
  ['any sender', T, '      sender_id: dto.coach_id,\n', ''],
  ['deleted too', T, '      deleted_at: null,\n', ''],
  ['block with the sender', T, '      sender: notInBlockWith(clientId),\n', ''],
  ['block with the head coach', T, '      coach: notInBlockWith(clientId),\n', ''],
  ['any kind', T, '    stored.session_type_id !== dto.session_type_id ||\n', ''],
  ['any start', T, '    !stored.times.includes(startAt) ||\n', ''],
  ['any length', T, ' ||\n    endOf(startAt, stored.duration_minutes).getTime() !== end.getTime()\n', '\n'],
  ['a used offer again', T, '  if (!stored.booked) return { ...offer, session: null };', '  if (Date.now()) return { ...offer, session: null };'],
  ['another start of a used offer', T, 'stored.booked.start_at !== startAt || !session', '!session'],
  ['a lapsed session', T, ' || !session || isLapsedRequest(session)) {', ' || !session) {'],
  ['the count of the mark', T, '  if (count !== 1) throw offerUnavailable();\n', ''],
  ['a used offer reads open', T, 'const open = booked || calendar?.minutes', 'const open = calendar?.minutes'],
  ['another length reads open', T, 'const open = booked || calendar?.minutes !== minutes ? undefined : calendar;', 'const open = booked ? undefined : calendar;'],
  ['a coach nobody can book reads open', T, '        if (!bookable.includes(kind.coach_id)) return;\n', ''],
  ['a welcome call ahead reads open', T, 'return calendar.welcomeAhead ? null : calendar;', 'return calendar;'],
  ['anybody offers', T, "caller.role === 'coach' ? await this.access.bookableCoachIds(client) : []", '[caller.id, client.id]'],
  ['waits for the yes', L, 'type.auto_approve || offer ?', 'type.auto_approve ?'],
  ['three open requests', L, 'if (!type.auto_approve && !offer) {', 'if (!type.auto_approve) {'],
  ['the title of the phone', L, "title: (!offer && dto.title.trim().slice(0, 200)) || type.name", "title: dto.title.trim().slice(0, 200) || type.name"],
  ['the ping goes to the sender', L, 'coachId: offer.chat_coach_id, clientId', 'coachId: dto.coach_id, clientId'],
  ['the key comes last', M, 'let sent = await this.earlierSend(thread, caller.id, key);', 'let sent: CoachMessage | null = null;'],
  ['the switch hides it', M, '[SHARE_CARD_TYPE, TIME_OFFER_CARD_TYPE]', '[SHARE_CARD_TYPE]'],
  ['the stored form leaks', M, 'card: snapshot ? { ...r.card, snapshot } : null', 'card: { ...r.card, snapshot: snapshot ?? r.card.snapshot }'],
  ['no block check on sending', M, 'if (await this.isEitherSideBlocked(caller.id, clientId)) {\n      throw new ForbiddenException({\n        error: \'BLOCKED\',\n        message: \'Messages cannot be sent to blocked users\',\n      });\n    }\n    const key', 'const key'],
  ['an offer can be edited', A, 'if (row.card?.card_type === TIME_OFFER_CARD_TYPE) {', 'if (row.card === undefined) {'],
  ['the start is not named', E, '  SLOT_UNAVAILABLE: OFFERED_START,\n', ''],
];
const SPECS = ['test/messaging/time-offer.spec.ts', 'test/scheduling-time-offer-booking.spec.ts'];

it('each break turns a named test red', () => {
  const out: string[] = [], alive: string[] = [];
  for (const [name, file, from, to] of BREAKS) {
    const src = fs.readFileSync(file, 'utf8');
    if (src.split(from).length !== 2) { alive.push(`NOT APPLIED ${name} (${src.split(from).length - 1})`); continue; }
    fs.writeFileSync(file, src.replace(from, () => to));
    const env = { ...process.env, CI: 'true' };
    delete env.JEST_WORKER_ID;
    const run = spawnSync('npx', ['jest', '--runInBand', ...SPECS], { encoding: 'utf8', env, maxBuffer: 1 << 28 });
    fs.writeFileSync(file, src);
    const text = `${run.stdout}\n${run.stderr}`, red = [...new Set([...text.matchAll(/^\s*● (.+)$/gm)].map((m) => m[1]))];
    const ran = /^Tests: .*$/m.exec(text)?.[0] ?? 'no result';
    out.push(`${name}: ${red.length} red (${ran}); first: ${red[0] ?? '-'}`);
    if (red.length === 0 || !/total/.test(ran) || /suite failed to run/.test(text)) alive.push(name);
  }
  // eslint-disable-next-line no-console
  console.log(`LS-M1 ${out.length} breaks\n${out.join('\n')}`);
  expect(alive).toEqual([]);
}, 1_300_000);
