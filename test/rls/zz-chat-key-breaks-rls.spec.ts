import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const P = 'src/messaging/chat-photos.ts';
const CASES = 'waits for the first|longer than its 15|while the first still copies';
/** name, what goes, what comes, the text to search after */
const BREAKS: [string, string, string, string][] = [
  ['0 nothing', 'again, TRANSACTION)', 'again, TRANSACTION)', 'usedBefore('],
  ['8 usedBefore with the limit of Prisma', 'again, TRANSACTION)', 'again)', 'usedBefore('],
];
it('breaks', () => {
  const out: string[] = [];
  for (const [name, text, to, from] of BREAKS) {
    const old = readFileSync(P, 'utf8');
    const at = old.indexOf(from);
    const i = at < 0 ? -1 : old.indexOf(text, at);
    if (i < 0) { out.push(`● BREAK ${name}: NOT APPLIED`); continue; }
    writeFileSync(P, old.slice(0, i) + to + old.slice(i + text.length));
    let json = '';
    try {
      json = execFileSync('npx', ['jest', '--config', 'jest.rls.config.js', '--json', '--runInBand', '--testTimeout=60000', '-t', CASES,
        'test/rls/chat-photo-late-rls.spec.ts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 });
    } catch (e) { json = String((e as { stdout?: string }).stdout ?? ''); }
    writeFileSync(P, old);
    let line = 'NO RESULT';
    try {
      const r = JSON.parse(json.slice(json.indexOf('{"num')));
      const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[] }) =>
        t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
      line = `${red.length} red, ${r.numPassedTests} green: ${red.join(' || ')}`;
      if (r.numRuntimeErrorTestSuites) line = 'SUITE DID NOT RUN ' + line;
    } catch { /* the line says it */ }
    out.push(`● BREAK ${name}: ${line}`);
  }
  throw new Error('\n' + out.join('\n'));
}, 1200000);
