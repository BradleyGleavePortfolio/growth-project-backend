/** Review seat LS, round 1, growth-project-backend#1440: each point of the rule undone alone. Never merge. */
import { spawnSync } from 'child_process';
import { readFileSync, rmSync, writeFileSync } from 'fs';

const ZONE = 'src/scheduling/coach-calendar-zone.ts';
const NOTES = 'src/notifications/notifications.service.ts';
const OPTIONS = 'src/scheduling/scheduling-booking-options.service.ts';
const NOTICE = 'src/notifications/recipient-timezone.ts';
const OPEN = 'src/scheduling/scheduling-open-slots.service.ts';
const list: Array<[string, string, Array<[string, string]>, string]> = [
  [
    '1 it stays: the calendar follows the last zone',
    ZONE,
    [
      [' || isValidTimezone(profile.timezone)) return;', ') return;'],
      ['knownCoachZone(person) ?? given', 'given'],
    ],
    'a week in Honolulu',
  ],
  [
    '2 the older zone is home: kept after the save instead of before it',
    NOTES,
    [
      ['      await keepCalendarZone(tx, userId, zone);\n      return tx.notificationPreferences.upsert({', '      const saved = await tx.notificationPreferences.upsert({'],
      ['        select: { timezone: true, timezone_source: true, timezone_updated_at: true },\n      });\n    });', '        select: { timezone: true, timezone_source: true, timezone_updated_at: true },\n      });\n      await keepCalendarZone(tx, userId, zone);\n      return saved;\n    });'],
    ],
    'without one, the zone given as a client is home',
  ],
  ['2 nothing for a client: any profile gets one', ZONE, [["person.role === 'student' || ", '']], 'a client: nothing'],
  [
    '3 one question: Los Angeles right after the profile',
    ZONE,
    [['return knownCoachZone(coach) ?? DEFAULT_COACH_TIMEZONE;', 'return coach?.coach_profile?.timezone && isValidTimezone(coach.coach_profile.timezone) ? coach.coach_profile.timezone : DEFAULT_COACH_TIMEZONE;']],
    'no zone in the profile: the one the phone gave',
  ],
  [
    '3 one statement: the phone is read a second time',
    OPEN,
    [['    const bookingsFrom = new Date(from.getTime() - DAY_MS);', '    await db.notificationPreferences.findUnique({ where: { user_id: coachId } });\n    const bookingsFrom = new Date(from.getTime() - DAY_MS);']],
    'the open times cost one statement more than before',
  ],
  ['4 the notice: the coach of a client counts by the profile alone', NOTICE, [['    knownCoachZone({', '    ((c: { coach_profile: { timezone: string | null } | null; notification_prefs: unknown }) => c.coach_profile?.timezone)({']], 'no zone in the profile: the one the phone gave'],
  ["4 the notice: the calendar before the person's own zone", NOTICE, [['    if (prefs?.timezone_updated_at) {', '    if (prefs?.timezone_updated_at && !(await coachProfileZone(prisma, recipientUserId))) {']], 'a week in Honolulu'],
  ['5 the options take what the notices do not', OPTIONS, [['usableTimeZone(patch.time_zone)', "(patch.time_zone === 'UTC' ? 'UTC' : usableTimeZone(patch.time_zone))"]], '"UTC" is refused'],
  [
    '6 nothing agreed moves: the sessions go along with the hours',
    OPTIONS,
    [['    const zone = coachCalendarZone({ ...coach, coach_profile: saved });', "    if (timezone) await this.prisma.$executeRaw`UPDATE \"CoachingSession\" SET start_at = start_at + interval '2 hours', end_at = end_at + interval '2 hours' WHERE coach_id = ${actor.id}`;\n    const zone = coachCalendarZone({ ...coach, coach_profile: saved });"]],
    'Kim moves to Denver',
  ],
];

it.each(list)('%s', (name, file, swaps, want) => {
  const src = readFileSync(file, 'utf8');
  let broken = src;
  for (const [from, to] of swaps) {
    expect(broken.split(from)).toHaveLength(2);
    broken = broken.replace(from, () => to);
  }
  const out = '/tmp/ls-1440-break.json';
  rmSync(out, { force: true });
  writeFileSync(file, broken);
  let red: string[] = [];
  let ran = 0;
  try {
    const args = ['jest', '--config', 'jest.rls.config.js', 'test/rls/coach-zone-rls.spec.ts', '--json', `--outputFile=${out}`];
    spawnSync('npx', args, { env: process.env, stdio: 'ignore', timeout: 100_000 });
    const [suite] = JSON.parse(readFileSync(out, 'utf8')).testResults;
    ran = suite.assertionResults.length;
    red = suite.assertionResults.filter((t: { status: string }) => t.status === 'failed').map((t: { title: string }) => t.title);
    process.stdout.write(`LS1440 BREAK ${name}: ${ran} run, red: ${red.join(' | ')}\n`);
  } finally {
    writeFileSync(file, src);
  }
  expect(ran).toBe(23);
  expect(red.filter((t) => t.includes(want))).not.toHaveLength(0);
}, 120_000);
