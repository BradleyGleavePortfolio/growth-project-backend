import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
it('breaks', () => {
  const file = 'src/wearables/ingestion/ingestion.service.ts';
  const old = readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const [name, to] of [['none (control)', 'await store(false)'], ['always the way for named', 'await store(true)']]) {
    if (!old.includes('await store(false)')) throw new Error('not applied');
    writeFileSync(file, old.replace('await store(false)', to));
    spawnSync('npx', ['jest', '--json', '--outputFile=/tmp/zz.json', '--runInBand', 'test/wearables/ingestion-source-record-replace.spec.ts', 'src/wearables/ingestion/ingestion.service.spec.ts'], { stdio: 'ignore' });
    writeFileSync(file, old);
    const r = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
    const red = r.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    out.push(`● BREAK ${name}: ${red.length} red of ${r.numTotalTests}: ${red.slice(0, 3).join(' || ')}`);
  }
  throw new Error('\n' + out.join('\n'));
}, 600000);
