// Throwaway, never merged: undoes each condition alone in the real files and prints which named cases turn red.
import { spawnSync } from 'child_process';
import { readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const GUARD = 'test/ci/pr-run-supersede.spec.ts';
const A = 'test/community/access/';
const PR = "github.event_name == 'pull_request' && github.event.pull_request.number || ";
const CANCEL = "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}";
const block: Array<[string, (s: string) => string]> = [
  ['01 group: pull_request not asked', (s) => s.replace(PR, 'github.event.pull_request.number || ')],
  ['02 group: no pull request number', (s) => s.replace(PR, '')],
  ['03 group: push not asked', (s) => s.replace("github.event_name == 'push' && github.run_attempt", 'github.run_attempt')],
  ['04 group: the attempt not asked', (s) => s.replace("github.run_attempt == '1' && ", '')],
  ['05 group: no word main', (s) => s.replace("'1' && 'main'", "'1'")],
  ['06 group: as before this change', (s) => s.replace("github.event_name == 'push' && github.run_attempt == '1' && 'main' || ", '')],
  ['07 group: no run id at the end', (s) => s.replace("'main' || github.run_id }}", "'main' }}")],
  ['08 cancel: not for a pull request', (s) => s.replace(CANCEL, "${{ github.event_name == 'push' }}")],
  ['09 cancel: not for a push', (s) => s.replace(CANCEL, "${{ github.event_name == 'pull_request' }}")],
  ['10 cancel: always', (s) => s.replace(CANCEL, 'true')],
  ['11 group: github.ref', (s) => s.replace(/-pr-\$\{\{ .* \}\}/, '-pr-${{ github.ref }}')],
  ['12 no block', (s) => s.replace(/\nconcurrency:\n {2}group: .*\n {2}cancel-in-progress: .*\n/, '\n')],
];
const cases: Array<[string, string, string, (s: string) => string]> = [
  ...['ci.yml', 'codeql.yml', 'optional-checks.yml'].flatMap((f) =>
    block.map(([n, b]): [string, string, string, (s: string) => string] => [`${f} ${n}`, `.github/workflows/${f}`, GUARD, b]),
  ),
  ['list: a name left out', `${A}ls-1185-bite-read-forms.spec.ts`, `${A}ls-1185-bite-registered-readers.spec.ts`, (s) => s.replace("'bound method', ", '')],
  ['list: a name in two files', `${A}ls-1185-bite-raw-and-blocks.spec.ts`, `${A}ls-1185-bite-registered-readers.spec.ts`, (s) => s.replace("'raw query', ", "'raw query', 'direct', ")],
  ['list: a name commented out', `${A}ls-1185-bite-registered-readers.spec.ts`, `${A}ls-1185-bite-registered-readers.spec.ts`, (s) => s.replace("      'registered removed-message words exposed',", "      // 'registered removed-message words exposed',")],
];

/** The titles of the red cases of one spec file. */
function red(spec: string): string[] {
  const report = join(ROOT, 'main-queue-breaks.json');
  const args = [require.resolve('jest/bin/jest'), '--runInBand', '--json', `--outputFile=${report}`, spec];
  if (spec.includes('bite')) args.push('-t', 'each of the eleven');
  try {
    spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 110000, maxBuffer: 1 << 26 });
    const out = JSON.parse(readFileSync(report, 'utf8'));
    expect(out.numRuntimeErrorTestSuites).toBe(0);
    return out.testResults[0].assertionResults.filter((r: { status: string }) => r.status === 'failed').map((r: { title: string }) => r.title);
  } finally {
    rmSync(report, { force: true });
  }
}

it('unbroken: nothing is red', () => {
  expect([red(GUARD), red(`${A}ls-1185-bite-registered-readers.spec.ts`)]).toEqual([[], []]);
}, 240000);

it.each(cases)('%s', (name, file, spec, brk) => {
  const path = join(ROOT, file);
  const before = readFileSync(path, 'utf8');
  const after = brk(before);
  expect(after).not.toBe(before);
  try {
    writeFileSync(path, after);
    const titles = red(spec);
    process.stdout.write(`BREAK ${name} | red ${titles.length} | ${titles.map((t) => t.slice(0, 70)).join(' ## ')}\n`);
    expect(titles.length).toBeGreaterThan(0);
  } finally {
    writeFileSync(path, before);
  }
}, 120000);
