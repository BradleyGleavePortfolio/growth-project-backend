import { spawnSync } from 'child_process';
import * as fs from 'fs';
jest.setTimeout(20 * 60 * 1000);
const BILL = 'src/billing/billing.service.ts';
const TF = 'src/email/templates/payment-failed.hbs';
const TU = 'src/email/templates/checkout-unfinished.hbs';
const O = 'test/zz-ls-offer.spec.ts';
const ALL = [O, 'test/money-emails.spec.ts', 'test/coach-billing.controller.spec.ts', 'test/mobile-coach-billing.controller.spec.ts'];
const steps: Array<[string, string, string, string, string[]]> = [
  ['coach name shown as html', TF, '{{recipient_name}}{{/if}}', '{{{recipient_name}}}{{/if}}', [O]],
  ['reason shown as html', TF, '{{failure_reason}}', '{{{failure_reason}}}', [O]],
  ['buyer name shown as html', TU, '{{recipient_name}}{{/if}}', '{{{recipient_name}}}{{/if}}', [O]],
  ['OFFERED RULE of the login page', BILL, '\\/p\\/login\\//.test(url)', '\\/p\\/login\\/[^\\s"]+$/.test(url)', ALL],
];
const run = (specs: string[]) => {
  const out = `/tmp/ls-${Date.now()}.json`;
  spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...specs], { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined } });
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  const bad = j.testResults.flatMap((r: any) => r.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
  return `${j.numFailedTests} of ${j.numTotalTests}${j.numRuntimeErrorTestSuites ? ' FILE BROKEN' : ''} | ${bad.join(' // ').slice(0, 260)}`;
};
it('steps', () => {
  const lines = [`STEP none | ${run(ALL)}`];
  for (const [name, file, from, to, specs] of steps) {
    const was = fs.readFileSync(file, 'utf8');
    if (was.split(from).length !== 2) { lines.push(`STEP ${name} | NOT APPLIED`); continue; }
    fs.writeFileSync(file, was.split(from).join(to));
    try { lines.push(`STEP ${name} | ${run(specs)}`); } finally { fs.writeFileSync(file, was); }
  }
  process.stdout.write(lines.join('\n') + '\n');
});
