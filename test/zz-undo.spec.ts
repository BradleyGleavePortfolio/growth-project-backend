/** Throwaway, never committed: undoes one part at a time and prints which cases turn red. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const B = 'src/scheduling/scheduling-coach-booking.service.ts';
const D = 'src/scheduling/session-series.ts';
const E = 'src/notifications/emitters/booking.emitter.ts';
const P = 'src/notifications/push/push-delivery.service.ts';
const F = 'src/filters/error-details.ts';
type Change = [file: string, from: string, to: string];
const UNDO: Array<[string, ...Change[]]> = [
  ['an id of another coach', [B, 'there.coach_id !== actor.id || ', '']],
  ['the read of what holds the range', [B, 'if (taken.length > 0) throw slotsTaken(taken);', '']],
  ['no 5 minutes', [B, '        assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);\n        assertWithinBookingWindow(last', '        assertWithinBookingWindow(last']],
  ['an owner may book', [B, "if (actor.role === 'coach') return;", "if (actor.role !== 'student') return;"]],
  ['a client may book', [B, "if (actor.role === 'coach') return;", "if (actor.role !== 'owner') return;"]],
  ['168 hours in place of the wall clock', [D, 'weeklyStart(one, weeks, tz).getTime() === start.getTime()', '(start.getTime() - one.getTime()) % WEEK_MS === 0']],
  ['any order', [D, 'i === 0 || start > starts[i - 1]', 'i >= 0']],
  ['the first start alone tells the time', [D, ' || follow(starts[starts.length - 1])', '']],
  ['the last start alone tells the time', [D, 'follow(starts[0]) || ', '']],
  ['no weeks between the starts', [B, 'if (!areWeeksApart(starts, calendar.timezone)) throw unreadDates();', '']],
];

it('undoes each part once', () => {
  const lines: string[] = [];
  for (const [name, ...changes] of UNDO) {
    const before = new Map(changes.map(([file]) => [file, readFileSync(file, 'utf8')]));
    let found = true;
    for (const [file, from, to] of changes) {
      const now = readFileSync(file, 'utf8');
      found &&= now.split(from).length === 2;
      writeFileSync(file, now.replace(from, () => to));
    }
    if (found) {
      spawnSync('npx', ['jest', '--ci', '--json', '--outputFile=undo.json', '-w', '3', '--testTimeout=4000', 'test/coach-booking-dates.spec.ts', 'test/scheduling-coach-booking-press.spec.ts', 'test/booking-lock-screen-push.spec.ts'], { encoding: 'utf8' });
      const out = JSON.parse(readFileSync('undo.json', 'utf8'));
      const red = out.testResults.flatMap((r: { assertionResults: Array<{ status: string; title: string }>; message: string }) =>
        r.assertionResults.length ? r.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title) : [`SUITE: ${r.message.slice(0, 300)}`],
      );
      lines.push(`UNDO ${name}: ${red.length} red${red.map((t: string) => `\n   - ${t}`).join('')}`);
    } else lines.push(`UNDO ${name}: NOT FOUND ONCE`);
    for (const [file, whole] of before) writeFileSync(file, whole);
  }
  process.stdout.write(`\n${lines.join('\n')}\nUNDO END\n`);
}, 1_600_000);
