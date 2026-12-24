import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

/** LS seat: the brief's own thread bound taken out; do the suites without a database notice? */
it('the brief without its own thread bound', () => {
  const f = 'src/coach/brief/coach-brief.service.ts';
  const kept = readFileSync(f, 'utf8');
  const from = '          ...ownThreads(coachId, briefMode),\n          // COUNT-DELETED-BE';
  expect(kept.split(from)).toHaveLength(2);
  const run = () => {
    const r = spawnSync('npx', ['jest', 'test/coach-brief-moved-client.spec.ts', 'test/coach-brief.service.spec.ts', 'test/coach-brief-row-caps.spec.ts'], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, TEST_DATABASE_URL: '' } });
    return `${r.stdout}${r.stderr}`.split('\n').filter((l) => /^(Tests|PASS|FAIL)|●/.test(l)).slice(0, 12).join('\n');
  };
  const whole = run();
  try {
    writeFileSync(f, kept.replace(from, '          // COUNT-DELETED-BE'));
    console.log(`BOUND whole\n${whole}\nBOUND broken\n${run()}`);
  } finally {
    writeFileSync(f, kept);
  }
}, 600_000);
