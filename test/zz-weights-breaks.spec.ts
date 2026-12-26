import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const S = 'src/wearables/ingestion/ingestion.service.ts';
const C = 'src/wearables/samples/wearable-samples.controller.ts';
const D = 'src/wearables/samples/dto/replace-weights.dto.ts';
/** name, file, text inside the new part, what it becomes. `from` limits the search to what follows it. */
const BREAKS: [string, string, string, string, string?][] = JSON.parse(readFileSync(process.env.BREAKS_FILE || 'test/zz-breaks.json', 'utf8'));
const LIVE = !!process.env.TEST_DATABASE_URL;
const out: string[] = [];
it('breaks', () => {
  void [S, C, D];
  for (const [name, file, text, to, from] of BREAKS) {
    const old = readFileSync(file, 'utf8');
    const at = from ? old.indexOf(from) : 0;
    const i = at < 0 ? -1 : old.indexOf(text, at);
    if (i < 0) { out.push(`● BREAK ${name}: NOT APPLIED`); continue; }
    writeFileSync(file, old.slice(0, i) + to + old.slice(i + text.length));
    const args = LIVE
      ? ['jest', '--config', 'jest.rls.config.js', '--json', '--runInBand', 'test/rls/weights-replace-rls.spec.ts']
      : ['jest', '--json', '--runInBand', 'test/wearables/weights-replace.spec.ts', 'test/wearables/wearables-throttle-isolation.spec.ts', 'test/send-once.table.spec.ts'];
    let json = '';
    try { json = execFileSync('npx', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); }
    catch (e) { json = String((e as { stdout?: string }).stdout ?? ''); }
    writeFileSync(file, old);
    let line = 'NO RESULT';
    try {
      const r = JSON.parse(json.slice(json.indexOf('{"')));
      const red = r.testResults.flatMap((t: { assertionResults: { status: string; title: string }[]; message: string }) =>
        t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
      line = `${red.length} red of ${r.numTotalTests}: ${red.slice(0, 4).join(' || ')}`;
      if (r.numRuntimeErrorTestSuites) line = 'SUITE DID NOT RUN ' + line;
    } catch { /* line says it */ }
    out.push(`● BREAK ${name}: ${line}`);
  }
  process.stderr.write('\n' + out.join('\n') + '\n');
  throw new Error('\n' + out.join('\n'));
}, 1500000);
