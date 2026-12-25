// @ts-nocheck
/** Throwaway: undoes one part at a time and runs the author's suites. Never merge. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const SVC = 'src/scheduling/scheduling-coach-booking.service.ts';
const SER = 'src/scheduling/session-series.ts';
const EMI = 'src/notifications/emitters/booking.emitter.ts';
const PUSH = 'src/notifications/push/push-delivery.service.ts';
const SPECS = [
  'test/coach-booking-dates.spec.ts',
  'test/scheduling-coach-booking.spec.ts',
  'test/scheduling-coach-booking-press.spec.ts',
  'test/booking-lock-screen-push.spec.ts',
];
const cases: Array<[string, string, string, string]> = [
  ['wall clock: 168 hours', SER, "return utcFromLocal(year, month, day + 7 * weeks, minuteOfDay, tz);", "void [year, month, day, minuteOfDay, utcFromLocal]; return new Date(first.getTime() + weeks * WEEK_MS);"],
  ['who is bookable not asked', SVC, '(await this.access.bookableCoachIds(client, db)).includes(coachId) &&', ''],
  ['the block not asked', SVC, '!(await this.access.inBlockWithCoach(client, coachId, db));', 'true;'],
  ['the id not asked', SVC, 'if (there) {', 'if (there && there.id === "x") {'],
  ['any client for the id', SVC, '|| there.client_id !== dto.client_id', ''],
  ['any coach for the id', SVC, 'there.coach_id !== actor.id || ', ''],
  ['the id with another coach at once', SVC, "=== 'P2002') throw unreadDates();", "=== 'P2002x') throw unreadDates();"],
  ['what only the floor saw not named', SVC, 'if (isUnnamedOverlap(err))', 'if (isUnnamedOverlap(err) && !err)'],
  ['lapsed requests not closed', SVC, 'const lapsed = await expireLapsedForCoach(tx, actor.id, now);', 'const lapsed = false ? await expireLapsedForCoach(tx, actor.id, now) : [];'],
  ['the far end of the last start', SVC, 'assertWithinBookingWindow(last, now, OUTER_BOOKING_BOUNDS);', ''],
  ['a welcome call repeats', SVC, 'type.is_welcome && ask.count > 1', 'type.is_welcome && ask.count > 99'],
  ['one alone carries the mark', SVC, 'count > 1 ? dto.id : null', 'dto.id'],
  ['one notice for each session', SVC, 'await this.bookingEmitter.emitBookedByCoach({', 'for (const _id of booked.ids) await this.bookingEmitter.emitBookedByCoach({'],
  ['the weeks between not asked', SVC, 'if (!areWeeksApart(starts, calendar.timezone)) throw unreadDates();', ''],
  ['a first day off left out', SER, "(state === 'time_off' && week > 0)", "state === 'time_off'"],
  ['names of clients who left', SVC, 'AND: [await this.access.sessionsStillTheirs(coachId)],', ''],
  ['a client who left shown again', SVC, 'await this.access.assertSessionStillTheirs(actor, there, tx);', ''],
  ['anybody is the coach', SVC, "if (actor.role === 'coach') return;", 'if (actor.role) return;'],
  ['the lock screen flag lost in the queue', PUSH, "...(o.coachBooked === 'one' || o.coachBooked === 'several'", "...(o.coachBooked === 'none'"],
  ['the weekday of UTC', EMI, "new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' })", "new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' })"],
];

jest.setTimeout(20 * 60_000);
it('LS mutations', () => {
  const green: string[] = [];
  for (const [name, file, from, to] of [['nothing undone', SVC, 'MAX_SESSIONS = 52', 'MAX_SESSIONS = 52'], ...cases]) {
    const src = readFileSync(file, 'utf8');
    if (src.split(from).length !== 2) {
      process.stdout.write(`\n● LSM ${name}: NOT APPLIED (${src.split(from).length - 1})\n`);
      green.push(name);
      continue;
    }
    writeFileSync(file, src.replace(from, () => to));
    let out = '';
    try {
      execFileSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/ls.json', ...SPECS], { stdio: 'ignore', timeout: 240_000 });
    } catch {
      /* red is what is asked for */
    } finally {
      writeFileSync(file, src);
    }
    const r = JSON.parse(readFileSync('/tmp/ls.json', 'utf8'));
    const red = r.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    const dead = r.testResults.filter((s: any) => s.assertionResults.length === 0).length;
    out = `${red.length} red of ${r.numTotalTests}${dead ? `, ${dead} files did not start` : ''}: ${red.slice(0, 3).join(' ## ')}`;
    process.stdout.write(`\n● LSM ${name}: ${out}\n`);
    if (red.length === 0) green.push(name);
  }
  expect(green).toEqual(['nothing undone']);
});
