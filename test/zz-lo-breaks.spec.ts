// Throwaway: each break alone, then the suites; prints what turned red. Never merged.
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';

const ROOT = path.join(__dirname, '..');
const NAME = 'test/app-name-in-emails.spec.ts';
const DAY = 'test/active-today-be.spec.ts';
const BREAKS: [string, string, string, string, string[]][] = [
  ['none', 'src/email/email-sender.ts', '', '', [NAME, DAY]],
  ['sender: a full setting wins again', 'src/email/email-sender.ts',
    'if (parsed) return `${EMAIL_SENDER_NAME} <${parsed.address}>`;',
    "if (parsed) return parsed.value.includes('<') ? parsed.value : `${EMAIL_SENDER_NAME} <${parsed.address}>`;", [NAME]],
  ['sender: another mailbox of the same domain', 'src/email/email-sender.ts',
    '<${parsed.address}>`;', '<noreply@${parsed.domain}>`;', [NAME]],
  ['sender: only the name, no address', 'src/email/email.service.ts',
    "this.fromAddress = resolveEmailSender(this.config, 'resend');", 'this.fromAddress = sender.address;', [NAME]],
  ['SendGrid: name inside the address again', 'src/notifications/digest.service.ts',
    'email: parseEmailSender(from)?.address', 'email: from', [NAME]],
  ['grammar: in The TGP Fitness app', 'src/email/templates/trial-ending.hbs',
    'in the TGP Fitness app', 'in The TGP Fitness app', [NAME]],
  ['half a name in a subject', 'src/email/email.service.ts',
    "'Welcome to TGP Fitness',", "'Welcome to TGP',", [NAME, 'test/email.service.spec.ts']],
  ['half a name in a template', 'src/email/templates/payment-failed.hbs',
    'recent TGP Fitness payment', 'recent TGP payment', [NAME]],
  ['half a name on the pay page', 'src/storefront/pay-page.html.ts',
    '${coach} on TGP Fitness`', '${coach} on TGP`', [NAME]],
  ['old name with a dash that does not break, in a subject', 'src/email/email.service.ts',
    "'Your weekly TGP Fitness summary'", "'Your weekly Growth\\u2011Project summary'", [NAME]],
  ['card sheet: half a name', 'src/checkout/client-billing.service.ts',
    "merchant_display_name: 'TGP Fitness'", "merchant_display_name: 'TGP'", [NAME]],
  ['day: no bound on the date of the check-in', 'src/coach/command-center/coach-home-day.ts',
    'date: { gte: asDate(daysBefore(today, 2)), lte: asDate(daysBefore(today, -2)) },', '', [DAY]],
  ['day: no end of the day', 'src/coach/command-center/coach-home-day.ts',
    'logged_at: { gte: todayFrom, lte: now },', 'logged_at: { gte: todayFrom },', [DAY, 'test/coach-home-day.spec.ts']],
  ['day: every client, also one who does not share', 'src/coach/command-center/command-center.service.ts',
    'checkInsToday(shared.habits, tz, at)', 'checkInsToday(clientIds, tz, at)',
    [DAY, 'test/coach-sharing-coach-reads.spec.ts', 'test/command-center.service.spec.ts']],
  ['day: the zone of everybody is Los Angeles', 'src/coach/command-center/command-center.service.ts',
    'checkInsToday(shared.habits, tz, at)', "checkInsToday(shared.habits, 'America/Los_Angeles', at)", [DAY]],
];

it('each break alone', () => {
  const out: string[] = [];
  for (const [what, file, from, to, suites] of BREAKS) {
    const full = path.join(ROOT, file);
    const text = fs.readFileSync(full, 'utf8');
    if (text.split(from).length !== 2 && from !== '') throw new Error(`${what}: not one place`);
    fs.writeFileSync(full, from === '' ? text : text.replace(from, () => to));
    const res = path.join(ROOT, 'zz-out.json');
    spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', `--outputFile=${res}`, ...suites], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    fs.writeFileSync(full, text);
    const r = JSON.parse(fs.readFileSync(res, 'utf8'));
    const red = r.testResults.flatMap((s: { assertionResults: { status: string; title: string }[]; message: string }) =>
      s.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 80)));
    const broke = r.testResults.filter((s: { assertionResults: unknown[] }) => s.assertionResults.length === 0).length;
    out.push(`LO-BREAK ${what} | ${red.length > 0 || broke > 0 ? 'RED' : 'GREEN'} | failed ${r.numFailedTests} of ${r.numTotalTests}, suites that did not run ${broke} | ${red.slice(0, 3).join(' ; ')}`);
  }
  throw new Error(`● ${out.join('\n● ')}`);
}, 900000);
