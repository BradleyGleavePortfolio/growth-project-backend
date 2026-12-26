import { spawnSync } from 'child_process';
import { readFileSync, rmSync, writeFileSync } from 'fs';

const ZONE = 'src/scheduling/coach-calendar-zone.ts';
const NOTES = 'src/notifications/notifications.service.ts';
const OPTIONS = 'src/scheduling/scheduling-booking-options.service.ts';
const OLD = "?.timezone ?? 'America/Los_Angeles'";
const WALK = ['a week in Honolulu', 'the admin'];
const PHONE_ONLY = ['no zone in the profile: the one the phone gave'];
const list: Array<[string, string, string, string, string[]]> = [
  ['the write looks no more at what stands there', ZONE, 'where: { user_id: userId, timezone: profile.timezone }', 'where: { user_id: userId }', ['a zone that is written while the phone gives one stands']],
  ['a later zone moves it', ZONE, ` || isValidTimezone(profile.timezone)) return;
  await tx.coachProfile.updateMany({
    where: { user_id: userId, timezone: profile.timezone },
    data: { timezone: knownCoachZone(person) ?? given },`, `) return;
  await tx.coachProfile.updateMany({
    where: { user_id: userId, timezone: profile.timezone },
    data: { timezone: given },`, WALK],
  ['the new zone, not the older one', ZONE, 'knownCoachZone(person) ?? given', 'given', ['without one, the zone given as a client is home', 'not over the zone the phone gave before']],
  ['a zone nobody gave counts', ZONE, 'return phone?.timezone_updated_at ?', 'return phone ?', ['a row that nobody gave a zone for']],
  ['a client gets one too', ZONE, "person.role === 'student' || ", '', ['a client: nothing']],
  ['the phone before the profile', ZONE, 'if (profile && isValidTimezone(profile)) return', 'if (profile && isValidTimezone(profile) && !coach?.notification_prefs?.timezone_updated_at) return', ['the zone of the profile, not the phone', 'a week in Honolulu']],
  ['words that are no zone are taken', ZONE, 'if (profile && isValidTimezone(profile)) return', 'if (profile) return', ['words that are no zone in the profile']],
  ['PUT: no write', NOTES, 'await keepCalendarZone(tx, userId, zone);', '', ['a week in Honolulu', 'two first zones']],
  ['PUT: two saves', NOTES, 'const row = await this.prisma.$transaction(async (tx) => {', 'const row: any = await (async (go: any) => go(this.prisma))(async (tx: any) => {', ['one save']],
  ['PATCH: no write', NOTES, 'if (fields.timezone) await keepCalendarZone(db, userId, fields.timezone);', '', ['from the settings too']],
  ['PATCH: two saves', NOTES, 'data.timezone === undefined ? save(this.prisma) : this.prisma.$transaction(save)', 'save(this.prisma)', ['one save']],
  ['the open times read the profile alone', 'src/scheduling/scheduling-open-slots.service.ts', 'timezone: coachCalendarZone(coach)', `timezone: coach.coach_profile${OLD}`, PHONE_ONLY],
  ['the list of coaches reads the profile alone', 'src/scheduling/scheduling-access.service.ts', 'timezone: coachCalendarZone(u)', `timezone: u.coach_profile${OLD}`, PHONE_ONLY],
  ['the options read the profile alone', OPTIONS, 'toBookingOptions(coach?.coach_profile), coachCalendarZone(coach)', `toBookingOptions(coach?.coach_profile), coach?.coach_profile${OLD}`, PHONE_ONLY],
  ['the draft reads the profile alone', 'src/coach/command-center/churn-intervention.service.ts', 'timeZone: coachCalendarZone(coach)', `timeZone: coach?.coach_profile${OLD}`, PHONE_ONLY],
  ['the signups read the profile alone', 'src/invite-codes/coach-code-tools.service.ts', 'const tz = coachCalendarZone(coach)', `const tz = coach?.coach_profile${OLD}`, PHONE_ONLY],
  ['the notices read the profile alone', 'src/notifications/recipient-timezone.ts', '      notification_prefs: await', '      ignored: await', PHONE_ONLY],
  ['the options do not save the zone', OPTIONS, '...(timezone ? { timezone } : {}),', '', ['Kim moves to Denver']],
  ['the options answer the zone of before', OPTIONS, 'coachCalendarZone({ ...coach, coach_profile: saved })', 'coachCalendarZone(coach)', ['Kim moves to Denver']],
  ['the options refuse nothing', OPTIONS, 'if (timezone === null) {', 'if (timezone === 0) {', ['"Denver" is refused', '"UTC" is refused', '"" is refused', 'null is refused', '7 is refused']],
  ['the open times of a minute ago stay', 'src/scheduling/scheduling.service.ts', '', '', ['Kim moves to Denver']],
];

it.each(list)('%s', (name, file, from, to, want) => {
  const src = readFileSync(file, 'utf8');
  let broken = src;
  if (from) {
    expect(src.split(from)).toHaveLength(2);
    broken = src.replace(from, () => to);
  } else {
    const at = src.indexOf('this.openSlots.invalidateCoach(actor.id);', src.indexOf('async updateMyBookingOptions('));
    expect(at).toBeGreaterThan(0);
    broken = src.slice(0, at) + src.slice(src.indexOf(';', at) + 1);
  }
  const out = '/tmp/coach-zone-break.json';
  rmSync(out, { force: true });
  writeFileSync(file, broken);
  let red: string[] = [];
  try {
    const args = ['jest', '--config', 'jest.rls.config.js', 'test/rls/coach-zone-rls.spec.ts', '--json', `--outputFile=${out}`];
    spawnSync('npx', args, { env: process.env, stdio: 'ignore', timeout: 100_000 });
    const [suite] = JSON.parse(readFileSync(out, 'utf8')).testResults;
    red = suite.assertionResults.filter((t: any) => t.status === 'failed').map((t: any) => t.title);
    process.stdout.write(`BREAK ${name}: ${suite.assertionResults.length} run, red: ${red.join(' | ')}\n`);
  } finally {
    writeFileSync(file, src);
  }
  for (const title of want) expect(red.filter((t) => t.includes(title))).not.toHaveLength(0);
}, 120_000);
