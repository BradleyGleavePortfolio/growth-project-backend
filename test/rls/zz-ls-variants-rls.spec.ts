import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const O = 'src/onboarding/onboarding.service.ts';
const R = 'src/roman/context/roman-client-context.service.ts';
const mine = 'test/rls/ls-signup-keeps-coach-rls.spec.ts';
const theirs = 'test/rls/signup-keeps-coach-rls.spec.ts';
type V = { name: string; spec: string; edit: () => void };
const swap = (f: string, from: string, to: string) => {
  const s = readFileSync(f, 'utf8');
  if (s.split(from).length !== 2) throw new Error(`found ${s.split(from).length - 1} times: ${from}`);
  writeFileSync(f, s.replace(from, () => to));
};
const LOCK = '          await lockProfileRow(tx, clientId);\n';
const variants: V[] = [
  { name: 'MAIN (own spec)', spec: mine, edit: () => { writeFileSync(O, readFileSync('test/rls/zz-main/o.txt')); writeFileSync(R, readFileSync('test/rls/zz-main/r.txt')); } },
  { name: 'HEAD (own spec)', spec: mine, edit: () => undefined },
];
const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (t: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', t]);
const lines: string[] = [];
for (const v of variants) {
  const before = [O, R].map((f) => readFileSync(f, 'utf8'));
  try {
    v.edit();
    sql('DROP DATABASE IF EXISTS zz_ls WITH (FORCE)');
    sql('CREATE DATABASE zz_ls TEMPLATE rls_replay');
    const args = ['jest', '--config', 'jest.rls.config.js', v.spec, '--runInBand', '-t', 'F1', '--testTimeout=60000', '--json', '--outputFile=/tmp/zz.json'];
    const p = spawnSync('npx', args, { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_ls` } });
    const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
    const red: string[] = [];
    for (const f of out.testResults) {
      if (f.assertionResults.length === 0) red.push(`DID NOT RUN: ${String(f.message).slice(0, 300)}`);
      for (const a of f.assertionResults) if (a.status !== 'passed') red.push(a.title);
    }
    lines.push(`VARIANT ${v.name} | ran ${out.numTotalTests} | red ${red.length}`, ...red.map((r) => `  RED ${r}`));
    for (const m of new Set(`${p.stdout}${p.stderr}`.match(/LSOBS .*/g) ?? [])) if (/ (F1)/.test(m)) lines.push(`  ${m.slice(0, 700)}`);
  } catch (e) {
    lines.push(`VARIANT ${v.name} | NOT DONE ${String(e).slice(0, 200)}`);
  }
  [O, R].forEach((f, i) => writeFileSync(f, before[i]));
}
it('every variant is run', () => {
  process.stdout.write(`\n${lines.join('\n')}\n`);
  expect(lines.filter((l) => l.includes('NOT DONE'))).toEqual([]);
});
