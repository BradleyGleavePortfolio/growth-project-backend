/** LS seat: the red proof again, the four sources as they were before this change. Never merged. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const FILES = [
  'src/account-deletion/account-deletion.manifest.ts',
  'src/account-deletion/account-deletion.service.ts',
  'src/data-export/data-export.service.ts',
  'src/public-pages/trust-pages.html.ts',
];
const run = (spec: string, config: string) => {
  const out = `/tmp/ls-red-${process.pid}.json`;
  spawnSync('npx', ['jest', '--config', config, spec, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const got = JSON.parse(readFileSync(out, 'utf8'));
  const tests: Array<{ status: string; title: string }> = got.testResults.flatMap((r: any) => r.assertionResults);
  return [got.numFailedTests, got.numTotalTests, tests.filter((t) => t.status === 'passed').map((t) => t.title.slice(0, 60)).slice(0, 3)];
};
it('red on the sources before the change', () => {
  const was = FILES.map((f) => readFileSync(f, 'utf8'));
  FILES.forEach((f) => writeFileSync(f, readFileSync(`test/rls/ls-base/${f.split('/').pop()}.txt`, 'utf8')));
  try {
    const got = [
      run('test/rls/chat-photo-erase-rls.spec.ts', 'jest.rls.config.js'),
      run('test/privacy-words-be.spec.ts', 'jest.config.js'),
      run('test/privacy-coach-be.spec.ts', 'jest.config.js'),
      run('test/plan-day-edits.spec.ts', 'jest.config.js'),
    ];
    process.stdout.write(`\nLSR ${JSON.stringify(got)}\n`);
    expect(got.every(([failed]) => Number(failed) > 0)).toBe(true);
  } finally {
    FILES.forEach((f, i) => writeFileSync(f, was[i]));
  }
}, 300_000);
