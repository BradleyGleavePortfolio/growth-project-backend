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
  ['the look: the later of two sessions', [D, '.sort((a, b) => a.start_at.getTime() - b.start_at.getTime())', '']],
  ['no weeks between the starts', [B, 'if (!areWeeksApart(starts, calendar.timezone)) throw unreadDates();', '']],
  ['168 hours in place of the wall clock', [D, 'weeklyStart(starts[0], weeksOf(start), tz).getTime() === start.getTime()', '(start.getTime() - starts[0].getTime()) % WEEK_MS === 0']],
  ['any order', [D, '(i === 0 || start > starts[i - 1])', 'i >= 0']],
  ['the id asked before the lock', [B, '    let minutes = 0;\n', '    let minutes = 0;\n    const early = await this.prisma.coachingSession.findUnique({ where: { id: dto.id } });\n'], [B, 'const there = await tx.coachingSession.findUnique({ where: { id: dto.id } });', 'const there = early;']],
  ['the id not asked at all', [B, 'if (there) {', 'if (there && !there.id) {']],
  ['the times asked before the id', [B, '    let minutes = 0;\n', '    let minutes = 0;\n    assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);\n']],
  ['an id of another coach', [B, 'there.coach_id !== actor.id || ', '']],
  ['an id of another client', [B, ' || there.client_id !== dto.client_id', '']],
  ['an id of a client who left', [B, 'await this.access.assertSessionStillTheirs(actor, there, tx);', '']],
  ['an id used in the same second', [B, "=== 'P2002') throw unreadDates();", "=== 'P0') throw unreadDates();"]],
  ['no list of the taken starts', [B, '    starts: starts.map((start) => start.toISOString()),\n', '']],
  ['the list does not pass the filter', [F, '{ ...OFFERED_START, starts: isoList }', 'OFFERED_START']],
  ['the read of what holds the range', [B, 'if (taken.length > 0) throw slotsTaken(taken);', '']],
  ['what only the floor sees is not named', [B, 'if (isUnnamedOverlap(err)) throw', 'if (isUnnamedOverlap(null)) throw']],
  ['the count in the words of two', [B, 'starts.length > 1\n', 'starts.length > 99\n']],
  ['a request past its answer time', [B, 'await expireLapsedForCoach(tx, actor.id, now)', '[]']],
  ['its audit row', [B, "    await auditExpired(this.audit, booked.lapsed, 'booking');\n", '']],
  ['one after another in place of all or none', [B, 'await tx.coachingSession.createMany({ data: rows });', 'for (const data of rows) await tx.coachingSession.create({ data });']],
  ['a mark on one session alone', [B, 'count > 1 ? dto.id : null', 'dto.id']],
  ['no mark on a row', [B, 'count > 1 ? dto.id : null', 'null']],
  ['any client is bookable', [B, '(await this.access.bookableCoachIds(client, db)).includes(coachId) &&', '']],
  ['no block', [B, '&&\n      !(await this.access.inBlockWithCoach(client, coachId, db))', '']],
  ['a welcome call repeats', [B, 'type.is_welcome && ask.count > 1', 'false']],
  ['two welcome calls', [B, 'type.is_welcome && (await', 'false && (await']],
  ['no 5 minutes', [B, '        assertWithinBookingWindow(first, now, OUTER_BOOKING_BOUNDS);\n        assertWithinBookingWindow(last', '        assertWithinBookingWindow(last']],
  ['no 365 days for the last', [B, '        assertWithinBookingWindow(last, now, OUTER_BOOKING_BOUNDS);\n', '']],
  ['an owner may book', [B, "if (actor.role === 'coach') return;", "if (actor.role !== 'student') return;"]],
  ['a client may book', [B, "if (actor.role === 'coach') return;", "if (actor.role !== 'owner') return;"]],
  ['the words of a client for a busy calendar', [B, '.runBookingTx(actor.id, actor.role,', ".runBookingTx(actor.id, 'student',"]],
  ['the link of the kind', [B, 'hasUsableLink(type.default_meeting_url) ? type.default_meeting_url : null', 'null as string | null']],
  ['the answer waits for the calendar', [B, 'void this.provision(booked.ids, actor);', 'await this.provision(booked.ids, actor);']],
  ['all at once', [B, 'void this.provision(booked.ids, actor);', 'for (const id of booked.ids) void this.provision([id], actor);']],
  ['an error ends the work after the answer', [B, '      } catch (err) {\n        this.logger.error(`provisioning', '      } catch (err) {\n        return this.logger.error(`provisioning']],
  ['one notice per session', [B, 'await this.bookingEmitter.emitBookedByCoach({', 'for (const _each of starts) await this.bookingEmitter.emitBookedByCoach({']],
  ['the calendar kept in memory', [B, '    this.openSlots.invalidateCoach(actor.id);\n', '']],
  ['the audit row', [B, 'action: AuditAction.SESSION_BOOKED_BY_COACH,', 'action: AuditAction.SESSION_REQUESTED,']],
  ['the words of a confirmation', [B, 'await this.bookingEmitter.emitBookedByCoach({', 'await this.bookingEmitter.emitConfirmed({']],
  ['"session" after every kind', [E, '/\\bsessions?$/i.test(kind) ? kind : `${kind} session`', '`${kind} session`']],
  ["the coach's own zone for the weekday", [E, "{ timeZone: tz, weekday: 'long' }", "{ timeZone: 'America/Los_Angeles', weekday: 'long' }"]],
  ['the flag on its way to the lock screen', [E, '          ...(args.coachBooked ? { coachBooked: args.coachBooked } : {}),\n', '']],
  ['the flag kept by the sender', [P, "o.coachBooked === 'one' || o.coachBooked === 'several'", "o.coachBooked === 'none'"]],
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
