/** Undoes one part of the second way after the other and runs the suites of the pull request; where those stay green, the attack suite too. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const FILE: Record<string, string> = {
  H: 'src/wearables/ingestion/held-samples.ts',
  I: 'src/wearables/ingestion/ingestion.service.ts',
};
const BREAKS: [string, string, string, string][] = JSON.parse(readFileSync('test/ls-1444-breaks.json', 'utf8'));
type Result = { testResults: { message: string; assertionResults: { status: string; title: string }[] }[]; numTotalTests: number; numRuntimeErrorTestSuites: number };
const run = (args: string[], env: Record<string, string> = {}) => {
  const { stdout } = spawnSync('npx', ['jest', ...args, '--json', '--runInBand'], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, ...env },
  });
  try {
    const r: Result = JSON.parse(stdout.slice(stdout.indexOf('{"num')));
    const red = r.testResults.flatMap((t) => t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 60)));
    if (r.numRuntimeErrorTestSuites) return { red: -1, text: `DID NOT RUN ${r.testResults[0]?.message.slice(0, 200)}` };
    return { red: red.length, text: `${red.length} of ${r.numTotalTests}${red.length ? `: ${red.slice(0, 3).join(' | ')}` : ''}` };
  } catch {
    return { red: -1, text: 'NO RESULT' };
  }
};
it('breaks', () => {
  const lines: string[] = [];
  for (const [name, which, text, to] of [['00 none', 'H', 'import', 'import'], ...BREAKS]) {
    const file = FILE[which];
    const old = readFileSync(file, 'utf8');
    if (old.split(text).length < 2) {
      lines.push(`${name}: NOT APPLIED`);
      continue;
    }
    try {
      writeFileSync(file, old.replace(text, () => to));
      const live = run(['--config', 'jest.rls.config.js', 'test/rls/health-resend-rls.spec.ts']);
      const plain = run(['test/wearables/ingestion-source-record-replace.spec.ts']);
      let line = `${name}: live ${live.text} ;; plain ${plain.text}`;
      if (live.red + plain.red === 0) {
        line += ` ;; attack ${run(['--config', 'jest.rls.config.js', 'test/rls/ls-1444-r1-rls.spec.ts'], { LS_SEQ: '30' }).text}`;
      }
      lines.push(line);
    } finally {
      writeFileSync(file, old);
    }
  }
  process.stderr.write(`\n${lines.map((l) => `● BREAK ${l}`).join('\n')}\n`);
}, 1_500_000);
