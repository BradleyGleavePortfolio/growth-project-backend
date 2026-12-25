// LS lens, round 1: my own breaks, one jest run each. Prints one line for each.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..');
const APP = 'test/app-name-in-emails.spec.ts';
const DAY = 'test/active-today-be.spec.ts';
type Break = [name: string, file: string, from: string | null, to: string, specs: string[]];

const SENDER = 'src/email/email-sender.ts';
const DIGEST = 'src/notifications/digest.service.ts';
const HOME = 'src/coach/command-center/coach-home-day.ts';
const CENTER = 'src/coach/command-center/command-center.service.ts';
const NEAR = [DAY, 'test/coach-home-day.spec.ts', 'test/command-center.service.spec.ts'];
const SENDERS = [APP, 'test/b-emailfrom-126-sender.spec.ts', 'test/ls-1407-attack.spec.ts'];
const BUILT = [SENDERS[0], SENDERS[1]];

const BREAKS: Break[] = [
  ['the name is TGP alone', SENDER, "EMAIL_SENDER_NAME = 'TGP Fitness'", "EMAIL_SENDER_NAME = 'TGP'", BUILT],
  ['the address is lower-cased (their tests)', SENDER, '<${parsed.address}>`', '<${parsed.address.toLowerCase()}>`', BUILT],
  ['the address is lower-cased (with mine)', SENDER, '<${parsed.address}>`', '<${parsed.address.toLowerCase()}>`', SENDERS],
  ['the whole setting goes between the angles', SENDER, '<${parsed.address}>`', '<${parsed.value}>`', BUILT],
  ['a live sender falls back to the development one', SENDER, "if (transport.trim().toLowerCase() === 'log') return", 'if (transport) return', BUILT],
  ['SendGrid gets no name', DIGEST, 'parseEmailSender(from)?.address, name: EMAIL_SENDER_NAME }', 'parseEmailSender(from)?.address }', [APP]],
  ['SendGrid gets the domain', DIGEST, 'parseEmailSender(from)?.address, name', 'parseEmailSender(from)?.domain, name', [APP]],
  ['the emails take the development sender', 'src/email/email.service.ts', "this.fromAddress = resolveEmailSender(this.config, 'resend');", 'this.fromAddress = DEV_EMAIL_FROM_ADDRESS;', BUILT],
  ['a check-in of the future counts', HOME, 'logged_at: { gte: todayFrom, lte: now }', 'logged_at: { gte: todayFrom }', NEAR],
  ['the day bound is one day', HOME, "date: { gte: asDate(daysBefore(today, 2)), lte: asDate(daysBefore(today, -2)) }", "date: { gte: asDate(daysBefore(today, 1)), lte: asDate(daysBefore(today, -1)) }", NEAR],
  ['no day bound', HOME, "date: { gte: asDate(daysBefore(today, 2)), lte: asDate(daysBefore(today, -2)) },", '', NEAR],
  ['active today reads clients who do not share', CENTER, 'checkInsToday(shared.habits, tz, at)', 'checkInsToday(clientIds, tz, at)', [...NEAR, 'test/coach-sharing-coach-reads.spec.ts']],
  ['the number asks the clock, not the time of the call', CENTER, 'checkInsToday(shared.habits, tz, at)', 'checkInsToday(shared.habits, tz, new Date(0))', NEAR],
  ['new template file with the old name', 'src/email/templates/zz-new.hbs', null, '<p>From The Growth\n Project</p>', [APP]],
  ['new digest file with the old name', 'src/notifications/templates/zz-new.hbs', null, '<p>From The Growth&nbsp;<b>Project</b></p>', [APP]],
  ['a zero-width space in the name', 'src/email/templates/zz-new.hbs', null, '<p>The Growth&#8203;&#x200B; Project</p>', [APP]],
  ['a soft hyphen inside the word', 'src/email/templates/zz-new.hbs', null, '<p>The Gro&shy;wth Project</p>', [APP]],
  ['a new template no kind sends yet, a branch inside the name', 'src/email/templates/zz-new.hbs', null, '<p>The Growth {{#if x}}Project{{/if}}</p>', [APP]],
  ['a branch inside the name of a mail that is sent', 'src/email/templates/trial-ending.hbs', 'in the TGP Fitness app.', 'in the Growth {{#if coach_name}}Project{{/if}} app.', [APP]],
  ['a comment inside the name of a mail that is sent', 'src/email/templates/trial-ending.hbs', 'in the TGP Fitness app.', 'in the Growth {{! x }}Project app.', [APP]],
  ['a subject with a branch', 'src/email/email.service.ts', "'dispute-won': 'A dispute was won'", "'dispute-won': '{{#if zebra}}Growth Project{{else}}A dispute was won{{/if}}'", [APP]],
  ['a subject with two branches', 'src/email/email.service.ts', "'dispute-won': 'A dispute was won'", "'dispute-won': '{{#if zebra}}{{#unless lion}}Growth Project{{/unless}}{{/if}}A dispute was won'", [APP]],
  ['the subject of a digest', DIGEST, 'Your weekly summary', 'Your Growth Project summary', [APP]],
  ['a template in a folder below', 'src/email/templates/parts/foot.hbs', null, '<p>The Growth Project</p>', [APP]],
  ['the words the payout email is given', 'src/connect/fees/payout-notice-copy.ts', "title = 'A client was refunded'", "title = 'The Growth Project: a client was refunded'", [APP]],
  ['a mail built in the code, in a new file', 'src/email/zz-mail.ts', null, "export const mail = (to: string) => fetch('https://api.resend.com/emails', { method: 'POST', body: JSON.stringify({ to, subject: 'The Growth Project' }) });\n", [APP]],
];

jest.setTimeout(20 * 60_000);

it('prints what each break does', () => {
  const lines: string[] = [];
  for (const [name, file, from, to, specs] of BREAKS) {
    const full = path.join(root, file);
    const before = from === null ? null : fs.readFileSync(full, 'utf8');
    if (before !== null && before.split(String(from)).length < 2) {
      lines.push(`BREAK ${name} :: NOT APPLIED`);
      continue;
    }
    const dir = path.dirname(full);
    const newDir = !fs.existsSync(dir);
    if (newDir) fs.mkdirSync(dir);
    fs.writeFileSync(full, before === null ? to : before.replace(String(from), () => to));
    const out = path.join(root, 'zz-out.json');
    try {
      spawnSync('npx', ['jest', '--ci', '--runInBand', '--silent', '--json', `--outputFile=${out}`, ...specs], { cwd: root, encoding: 'utf8' });
      const r = JSON.parse(fs.readFileSync(out, 'utf8'));
      const red = r.testResults.flatMap((s: { assertionResults: { status: string; title: string }[] }) => s.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 70)));
      lines.push(`BREAK ${name} :: red=${r.numFailedTests} passed=${r.numPassedTests} brokenSuites=${r.numRuntimeErrorTestSuites} :: ${red.slice(0, 4).join(' | ')}`);
    } finally {
      if (before === null) fs.rmSync(newDir ? dir : full, { recursive: true });
      else fs.writeFileSync(full, before);
      fs.rmSync(out, { force: true });
    }
  }
  process.stdout.write(`\n${lines.join('\n')}\n`);
  // The lane shows only lines of failed tests: fail on purpose with the list.
  throw new Error(`RESULT\n${lines.join('\n')}`);
});
