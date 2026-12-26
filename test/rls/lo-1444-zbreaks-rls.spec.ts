import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const BREAKS: [string, string, string, string][] = JSON.parse(readFileSync('test/lo-breaks.json', 'utf8'));
it('breaks', () => {
  const out: string[] = [];
  for (const [name, file, text, to] of BREAKS) {
    const old = readFileSync(file, 'utf8');
    const i = old.indexOf(text);
    if (i < 0) { out.push(`● BREAK ${name}: NOT APPLIED`); continue; }
    writeFileSync(file, old.slice(0, i) + to + old.slice(i + text.length));
    const line: string[] = [];
    for (const [what, args] of [
      ['live', ['--config', 'jest.rls.config.js', 'test/rls/health-resend-rls.spec.ts']],
      ['plain', ['--config', 'jest.config.js', 'test/wearables/ingestion-source-record-replace.spec.ts']],
    ] as const) {
      let json = '';
      try { json = execFileSync('npx', ['jest', '--json', '--runInBand', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); }
      catch (e) { json = String((e as { stdout?: string }).stdout ?? ''); }
      try {
        const r = JSON.parse(json.slice(json.indexOf('{"num')));
        const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) => t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 60)));
        line.push(`${what} ${r.numRuntimeErrorTestSuites ? 'DID NOT RUN ' : ''}${red.length}/${r.numTotalTests} red: ${red.slice(0, 3).join(' || ')}`);
      } catch { line.push(`${what} NO RESULT`); }
    }
    writeFileSync(file, old);
    out.push(`● BREAK ${name}: ${line.join('  ##  ')}`);
  }
  process.stderr.write('\n' + out.join('\n') + '\n');
  throw new Error('\n' + out.join('\n'));
}, 1_500_000);
