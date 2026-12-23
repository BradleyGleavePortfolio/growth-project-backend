// @ts-nocheck
// Review scratch (LO round 5): breaks made one at a time. Never merge.
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'fs';
jest.setTimeout(1700_000);
const FS = 'src/food/food.service.ts', RT = 'src/food/food-word-root.ts', BL = 'src/food/food-brand-list.ts', WT = 'test/rls/food-word-root-rls.spec.ts', TS = 'test/fixtures/brand-foods-search/typed-searches.json';
const U = 'test/brand-foods-search.spec.ts', L = 'test/rls/brand-foods-search-rls.spec.ts';
const oldRoot = `const oldFold = (w: string) => (w.length <= 3 ? w : w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.endsWith('oes') ? w.slice(0, -2) : w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);`;
const M = JSON.parse(readFileSync('test/fixtures/lo5/mutants.json', 'utf8'));
it('breaks', () => {
  mkdirSync('/tmp/rls-suites', { recursive: true });
  const out = '/tmp/rls-suites/lo5-mutants.txt';
  writeFileSync(out, '');
  const run = (spec) => {
    const rls = spec.includes('/rls/');
    const file = `/tmp/lo5-${rls ? 'r' : 'u'}.json`;
    spawnSync('npx', ['jest', ...(rls ? ['--config', 'jest.rls.config.js'] : []), spec, '--runInBand', '--json', `--outputFile=${file}`], { env: process.env, encoding: 'utf8', timeout: 240000 });
    try {
      const r = JSON.parse(readFileSync(file, 'utf8')); spawnSync('rm', [file]);
      const bad = r.testResults.flatMap((t) => t.assertionResults.filter((a) => a.status === 'failed'));
      return { spec: spec.split('/').pop(), passed: r.numPassedTests, failed: r.numFailedTests, broken: r.numRuntimeErrorTestSuites, red: bad.map((a) => a.title.slice(0, 90)).slice(0, 8), msg: bad.map((a) => (a.failureMessages[0] ?? '').replace(/\u001b\[[0-9;]*m/g, '').slice(0, 6000)) , why: r.numRuntimeErrorTestSuites ? (r.testResults[0].message ?? '').slice(0, 600) : undefined };
    } catch (e) { return { spec, crashed: String(e).slice(0, 200) }; }
  };
  for (const m of M) {
    const before = m.edits.map(([f]) => [f, readFileSync(f, 'utf8')]);
    let ok = true;
    for (const [f, from, to] of m.edits) {
      const text = readFileSync(f, 'utf8');
      if (text.split(from).length !== 2) { ok = false; appendFileSync(out, `LO5M ${m.name}: NOT APPLIED in ${f} (${text.split(from).length - 1})\n`); break; }
      writeFileSync(f, text.replace(from, () => to));
    }
    if (ok) for (const s of m.specs) {
      const r = run(s);
      if (!m.full) delete r.msg;
      appendFileSync(out, `LO5M ${m.name}: ${JSON.stringify(r)}\n`);
    }
    for (const [f, text] of before) writeFileSync(f, text);
  }
});
