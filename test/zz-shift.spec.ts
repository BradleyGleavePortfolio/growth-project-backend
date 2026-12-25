import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

/** Runs the suites that read the true clock at other hours of the day: which of them hold hours against a day. */
const files: string[] = ["test/account-deletion/optional-tables-export-fence.spec.ts", "test/b-connect-126-not-ready-sync.spec.ts", "test/billquote-144-charge-quote.spec.ts", "test/ci/audit-gate.spec.ts", "test/command-center.service.spec.ts", "test/data-export-storage.spec.ts", "test/fix-1245r1-dm-responses-class.spec.ts", "test/gc3-web-trial.spec.ts", "test/guest-eligibility.spec.ts", "test/ls-1205-stored-insight-author.spec.ts", "test/push-delivery-round5.spec.ts", "test/zz-old-coach-reads.spec.ts"];
writeFileSync('/tmp/shift.js', `
const D = Date;
const real = D.now.bind(D);
const off = Number(process.env.SHIFT_MS || 0);
D.now = () => real() + off;
global.Date = new Proxy(D, {
  construct: (t, a, n) => Reflect.construct(t, a.length ? a : [D.now()], n === global.Date ? t : n),
  apply: () => new D(D.now()).toString(),
});
`);
const run = (off: number) => {
  spawnSync('npx', ['jest', '--config', 'jest.config.js', ...files, '--setupFiles', '/tmp/shift.js', '<rootDir>/test/jest.setup.ts', '--maxWorkers=4', '--json', '--outputFile=/tmp/zz.json'], { env: { ...process.env, SHIFT_MS: String(off) }, maxBuffer: 1 << 28 });
  const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
  writeFileSync('/tmp/zz.json', '{"testResults":[]}');
  const red = new Set<string>();
  for (const f of out.testResults) {
    const at = String(f.name).split('/test/').pop();
    if (f.assertionResults.length === 0) red.add(`DID NOT RUN ${at}: ${String(f.message).replace(/\s+/g, ' ').slice(0, 200)}`);
    for (const a of f.assertionResults) if (a.status === 'failed') red.add(`${at} :: ${a.title} | ${String(a.failureMessages[0]).split('\n').filter((x: string) => /Received|\+ |Error/.test(x)).slice(0, 2).join(' ; ').slice(0, 220)}`);
  }
  process.stdout.write(`\nSHIFT to ${new Date(Date.now() + off).toISOString()} | ran ${out.numTotalTests} in ${out.testResults.length} files | red ${red.size}${[...red].map((x) => `\nSHIFTRED   ${x}`).join('')}\n`);
};
it('runs at each hour', () => {
  run(0);
  const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  // 00:20 in London, New York (05:20Z) and Los Angeles (08:20Z), and 23:40Z, on the next days.
  for (const h of [24 + 20 / 60, 29 + 20 / 60, 32 + 20 / 60, 47 + 40 / 60]) run(day + h * 3_600_000 - Date.now());
}, 1_400_000);
