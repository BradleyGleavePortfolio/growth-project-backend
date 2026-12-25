import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

interface Mut { name: string; file: string; a: string; b: string }
const MUTS: Mut[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'utils/lo-muts.json'), 'utf8'));
const SPECS = ['test/coach-booking-dates.spec.ts', 'test/scheduling-coach-booking.spec.ts', 'test/scheduling-coach-booking-press.spec.ts'];
const root = path.join(__dirname, '..');

function run(): { failed: string[]; passed: number; suites: number } {
  const out = path.join(root, 'lo-out.json');
  spawnSync('npx', ['jest', '--ci', '--json', `--outputFile=${out}`, ...SPECS], { cwd: root, env: { ...process.env, JEST_WORKER_ID: undefined }, stdio: 'ignore' });
  const res = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.unlinkSync(out);
  const all = res.testResults.flatMap((t: { assertionResults: Array<{ status: string; title: string }> }) => t.assertionResults);
  return {
    failed: all.filter((t: { status: string }) => t.status === 'failed').map((t: { title: string }) => t.title),
    passed: all.filter((t: { status: string }) => t.status === 'passed').length,
    suites: res.numTotalTestSuites - res.numRuntimeErrorTestSuites,
  };
}

it('as it stands', () => {
  const r = run();
  process.stdout.write(`M-NONE ${JSON.stringify(r)}\n`);
  expect([r.failed, r.suites]).toEqual([[], 3]);
}, 300_000);

it.each(MUTS.map((m) => [m.name, m] as const))('undone: %s', (_n, m) => {
  const file = path.join(root, m.file);
  const was = fs.readFileSync(file, 'utf8');
  expect(was.split(m.a)).toHaveLength(2);
  try {
    fs.writeFileSync(file, was.split(m.a).join(m.b));
    const r = run();
    process.stdout.write(`M-UNDONE ${m.name} ${JSON.stringify([r.suites, r.passed, r.failed.length, r.failed.slice(0, 6)])}\n`);
    expect([r.suites, r.failed.length > 0]).toEqual([3, true]);
  } finally {
    fs.writeFileSync(file, was);
  }
}, 300_000);
