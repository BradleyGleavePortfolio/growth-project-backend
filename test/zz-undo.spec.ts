/** Throwaway, never committed: undoes one part at a time and prints which cases turn red. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const B = 'src/scheduling/scheduling-coach-booking.service.ts';
const D = 'src/scheduling/session-series.ts';
const O = 'src/scheduling/scheduling-open-slots.service.ts';
const C = 'src/scheduling/slot-computer.service.ts';
const UNDO: Array<[string, string, string, string]> = [
  ['168 hours in place of the wall clock', D, 'return utcFromLocal(year, month, day + 7 * weeks, minuteOfDay, tz);', 'return new Date(first.getTime() + weeks * 168 * 3_600_000 + 0 * (year + month + day + minuteOfDay));'],
  ['a first start is worked out again', D, 'if (weeks === 0) return first;', ''],
  ['any client is bookable', B, '(await this.access.bookableCoachIds(client, db)).includes(coachId) &&', ''],
  ['no block', B, '&&\n      !(await this.access.inBlockWithCoach(client, coachId, db))', ''],
  ['a coach account counts as a client', B, "row?.role === 'student' ?", 'row ?'],
  ['a request past its answer time holds', O, '          ...notLapsed(new Date()),\n', ''],
  ['a welcome call repeats', B, 'type.is_welcome && ask.count > 1', 'false'],
  ['two welcome calls', B, 'type.is_welcome && (await', 'false && (await'],
  ['past 365 days in the list', D, 'start_at > ask.until', 'week > 60'],
  ['no window for the first start', B, '    assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);\n', ''],
  ['a day off is never left out', D, " || (state === 'time_off' && week > 0)", ''],
  ['a first day off is left out', D, " && week > 0)", ')'],
  ['the list does not go on', D, 'if (!skipped) missing -= 1;', 'missing -= 1;'],
  ['no time off', D, "    if (overlapsTimeOff(overrides, from, to, coachTimezone)) return 'time_off';\n", ''],
  ['a piece the clocks skip counts', C, 'joinRanges(ranges).some((r) => r.startMin < asked', 'ranges.some((r) => r.startMin < asked'],
  ['only the day of the start', C, 'const days = [localDayKey(start, tz), localDayKey(end, tz)];', 'const days = [localDayKey(start, tz)];'],
  ['the hours of every kind', B, 'sessionTypeId: type.id,\n        excludeSessionId', 'sessionTypeId: null,\n        excludeSessionId'],
  ['the name of a client who left', B, '        AND: [await this.access.sessionsStillTheirs(coachId)],\n', ''],
  ['the default zone of the column', B, 'prefs?.timezone_updated_at ? usableTimeZone(prefs.timezone) : null', 'usableTimeZone(prefs?.timezone)'],
  ['a UTC stand-in', B, 'usableTimeZone(prefs.timezone) : null', 'prefs.timezone : null'],
  ['an owner may ask', B, "if (actor.role === 'coach') return;", "if (actor.role !== 'student') return;"],
  ['a client may ask', B, "if (actor.role === 'coach') return;", "if (actor.role !== 'owner') return;"],
  ['seconds are taken', B, 'start.getTime() % MINUTE_MS !== 0', 'Number.isNaN(start.getTime())'],
  ['a start without an offset', B, 'isRFC3339(value) ? String(value) : NaN', 'String(value)'],
  ['count 53', B, 'count > MAX_SESSIONS', 'count > 99'],
  ['the later of two sessions', D, '.sort((a, b) => a.start_at.getTime() - b.start_at.getTime())', ''],
  ['a read for each date', B, '    const names = await', '    for (const d of dates) await this.openSlots.coachTimezone(this.prisma, d ? actor.id : actor.id);\n    const names = await'],
];

it('undoes each part once', () => {
  const lines: string[] = [];
  for (const [name, file, from, to] of UNDO) {
    const whole = readFileSync(file, 'utf8');
    if (whole.split(from).length !== 2) {
      lines.push(`UNDO ${name}: NOT FOUND ONCE`);
      continue;
    }
    writeFileSync(file, whole.replace(from, () => to));
    spawnSync('npx', ['jest', '--ci', '--json', '--outputFile=undo.json', '-w', '3', 'test/coach-booking-dates.spec.ts', 'test/scheduling-coach-booking.spec.ts'], { encoding: 'utf8', env: { ...process.env, TS_JEST_X: '1' } });
    const out = JSON.parse(readFileSync('undo.json', 'utf8'));
    const red = out.testResults.flatMap((r: { assertionResults: Array<{ status: string; title: string }>; message: string }) =>
      r.assertionResults.length ? r.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title) : [`SUITE: ${r.message.slice(0, 300)}`],
    );
    lines.push(`UNDO ${name}: ${red.length} red${red.map((t: string) => `\n   - ${t}`).join('')}`);
    writeFileSync(file, whole);
  }
  process.stdout.write(`\n${lines.join('\n')}\nUNDO END\n`);
}, 1_400_000);
