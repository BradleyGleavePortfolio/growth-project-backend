// LO lens, throwaway: the next-week question as the change stands, and with one line changed.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
jest.setTimeout(600_000);
const TURN = 'src/copilot/copilot-turn.ts';
const was = 'isPlainDate(s.at) && localDay(noon) === a.to ? noon : moved';
const now = 'isPlainDate(s.at) && localDay(moved) !== a.to ? noon : moved';
const said: string[] = [];
afterAll(() => process.stdout.write(`\n${said.map((s) => `FIX| ${s}`).join('\n')}\n`));
function run(name: string) {
  const file = `/tmp/lo-fix-${Date.now()}.json`;
  try { execFileSync('node', ['node_modules/jest/bin/jest.js', '--ci', '--runInBand', '--json', `--outputFile=${file}`, 'test/lo-seven.spec.ts', 'test/roman-which-day.spec.ts', 'test/copilot/copilot-turn.spec.ts'], { stdio: 'ignore' }); } catch { /* counted below */ }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  said.push(`${name}: ${r.numPassedTests} green ${r.numFailedTests} red: ${r.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.fullName)).join(' ; ')}`);
}
it('as it stands, then with one line changed', () => {
  run('as it stands');
  const src = readFileSync(TURN, 'utf8');
  expect(src.split(was).length).toBe(2);
  try { writeFileSync(TURN, src.replace(was, () => now)); run('one line changed'); } finally { writeFileSync(TURN, src); }
});
