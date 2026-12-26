import { execSync, spawn } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';

const ZONE = 'src/scheduling/coach-calendar-zone.ts';
const NOTES = 'src/notifications/notifications.service.ts';
const OPTIONS = 'src/scheduling/scheduling-booking-options.service.ts';
const SLOTS = 'src/scheduling/scheduling-open-slots.service.ts';
const RECIPIENT = 'src/notifications/recipient-timezone.ts';
type Break = [string, string, Array<[string, string]>];
const list: Break[] = [
  ['P1 the zone follows the phone: the newest given is written each time', ZONE, [
    [" || isValidTimezone(profile.timezone)) return;", ') return;'], ['knownCoachZone(person) ?? given', 'given']]],
  ['P2a PUT does not keep it', NOTES, [['      await keepCalendarZone(tx, userId, zone);\n', '']]],
  ['P2b PATCH of the settings does not keep it', NOTES, [['      if (fields.timezone) await keepCalendarZone(db, userId, fields.timezone);\n', '']]],
  ['P2c PUT keeps it AFTER the save, so the new one counts as the older', NOTES, [
    ['      await keepCalendarZone(tx, userId, zone);\n      return tx.notificationPreferences.upsert({', '      const kept = await tx.notificationPreferences.upsert({'],
    ['        select: { timezone: true, timezone_source: true, timezone_updated_at: true },\n      });\n    });', '        select: { timezone: true, timezone_source: true, timezone_updated_at: true },\n      });\n      await keepCalendarZone(tx, userId, zone);\n      return kept;\n    });']]],
  ['P2d a client account gets one', ZONE, [["person.role === 'student' || ", '']]],
  ['P2e PUT keeps it outside the transaction of the save', NOTES, [['await keepCalendarZone(tx, userId, zone);', 'await keepCalendarZone(this.prisma, userId, zone);']]],
  ['P3a the phone counts before the profile', ZONE, [
    ['  if (profile && isValidTimezone(profile)) return profile;\n', ''],
    ['return phone?.timezone_updated_at ? usableTimeZone(phone.timezone) : null;', 'return (phone?.timezone_updated_at ? usableTimeZone(phone.timezone) : null) ?? (profile && isValidTimezone(profile) ? profile : null);']]],
  ['P3b a default nobody gave counts', ZONE, [['phone?.timezone_updated_at ? usable', 'phone ? usable']]],
  ['P3c nobody gave one: UTC, not Los Angeles', ZONE, [["= 'America/Los_Angeles';", "= 'UTC';"]]],
  ['P3d open times ask the profile alone', SLOTS, [['timezone: coachCalendarZone(coach)', "timezone: coachCalendarZone({ coach_profile: coach.coach_profile })"]]],
  ['P3e my coaches asks the profile alone', 'src/scheduling/scheduling-access.service.ts', [['timezone: coachCalendarZone(u)', 'timezone: coachCalendarZone({ coach_profile: u.coach_profile })']]],
  ['P3f the draft asks the profile alone', 'src/coach/command-center/churn-intervention.service.ts', [['coachCalendarZone(coach)', 'coachCalendarZone({ coach_profile: coach?.coach_profile })']]],
  ['P3g the signups ask the profile alone', 'src/invite-codes/coach-code-tools.service.ts', [['const tz = coachCalendarZone(coach)', 'const tz = coachCalendarZone({ coach_profile: coach?.coach_profile })']]],
  ['P3h one statement more for each open time asked', SLOTS, [['    const { timezone, options } = await this.coachCalendarProfile(db, coachId);\n', '    const { timezone, options } = await this.coachCalendarProfile(db, coachId);\n    for (let t = from.getTime(); t < to.getTime(); t += 7 * DAY_MS) await this.coachCalendarProfile(db, coachId);\n']]],
  ['P4a the notices ask the profile alone', RECIPIENT, [['      notification_prefs: await prisma.notificationPreferences.findUnique({\n        where,\n        ...notification_prefs,\n      }),\n', '']]],
  ['P4b the calendar before the person own zone', RECIPIENT, [["    if (prefs?.timezone_updated_at) {\n      const supplied", "    if (prefs?.timezone_updated_at && !(await coachProfileZone(prisma, recipientUserId))) {\n      const supplied"]]],
  ['P5a the options take UTC', OPTIONS, [['usableTimeZone(patch.time_zone);', "(patch.time_zone === 'UTC' ? 'UTC' : usableTimeZone(patch.time_zone));"]]],
  ['P5b the options drop the zone in silence', OPTIONS, [['      ...(timezone ? { timezone } : {}),\n', '']]],
  ['P5c a save of another option clears the zone', OPTIONS, [['...(timezone ? { timezone } : {})', 'timezone: timezone ?? null']]],
  ['P5d the change waits a minute', 'src/scheduling/scheduling.service.ts', [['    const saved = await this.bookingOptions.updateMyBookingOptions(actor, dto);\n    this.openSlots.invalidateCoach(actor.id);\n', '    const saved = await this.bookingOptions.updateMyBookingOptions(actor, dto);\n']]],
  ['P6a a change takes the booked sessions along', OPTIONS, [['    const zone = coachCalendarZone({', "    if (timezone) await this.prisma.$executeRaw`UPDATE \"CoachingSession\" SET \"start_at\" = \"start_at\" + interval '2 hours', \"end_at\" = \"end_at\" + interval '2 hours' WHERE \"coach_id\" = ${actor.id} AND \"series_id\" IS NULL`;\n    const zone = coachCalendarZone({"]]],
  ['P6b a change takes the rows along', OPTIONS, [['    const zone = coachCalendarZone({', "    if (timezone) await this.prisma.$executeRaw`UPDATE \"CoachingSession\" SET \"start_at\" = \"start_at\" + interval '2 hours', \"end_at\" = \"end_at\" + interval '2 hours' WHERE \"coach_id\" = ${actor.id} AND \"series_id\" IS NOT NULL`;\n    const zone = coachCalendarZone({"]]],
];
// Alone, because its case looks at the locks of the whole database.
const alone: Break[] = [
  ['P2f the write does not look at what stands there now', ZONE, [['where: { user_id: userId, timezone: profile.timezone }', 'where: { user_id: userId }']]],
];

async function run([name, file, edits]: Break, n: number): Promise<string> {
  const dir = `/tmp/lo-brk-${n}`;
  execSync(`mkdir -p ${dir} && cp -r src test prisma scripts jest.config.js jest.rls.config.js babel.config.js tsconfig.json package.json ${dir}/ && ln -s ${process.cwd()}/node_modules ${dir}/node_modules`);
  let text = readFileSync(`${dir}/${file}`, 'utf8');
  for (const [from, to] of edits) {
    if (text.split(from).length !== 2) return `BREAK ${name}: NOT APPLIED (${text.split(from).length - 1} places)`;
    text = text.replace(from, () => to);
  }
  writeFileSync(`${dir}/${file}`, text);
  const out = `${dir}/out.json`;
  await new Promise<void>((done) => {
    const p = spawn('npx', ['jest', '--config', 'jest.rls.config.js', 'test/rls/coach-zone-rls.spec.ts', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { cwd: dir, env: process.env, stdio: 'ignore' });
    const t = setTimeout(() => p.kill('SIGKILL'), 200_000);
    p.on('exit', () => { clearTimeout(t); done(); });
  });
  if (!existsSync(out)) return `BREAK ${name}: NO RESULT`;
  const [suite] = JSON.parse(readFileSync(out, 'utf8')).testResults;
  const red = suite.assertionResults.filter((a: { status: string }) => a.status === 'failed').map((a: { title: string }) => a.title);
  return `BREAK ${name}: ${red.length} red of ${suite.assertionResults.length}: ${red.join(' | ')}`;
}

it('each part undone alone', async () => {
  const lines: string[] = [];
  const say = (l: string) => { lines.push(l); process.stdout.write(`${l}\n`); };
  say(await run(['nothing undone', ZONE, []], 90));
  say(await run(alone[0], 91));
  let next = 0;
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let n = next++; n < list.length; n = next++) say(await run(list[n], n));
  }));
  expect(lines.filter((l) => l.startsWith('BREAK P') && !/: [1-9]\d* red of/.test(l))).toEqual([]);
}, 1_300_000);
