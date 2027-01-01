// FAST-TESTS-BE: the required checks build-and-test and rls-live-tests each
// collect parts that run side by side. This file holds what keeps them honest:
// the collecting job always runs, is red unless every part ended with success,
// and is red unless the parts together ran each test file exactly once. It runs
// the collecting job's own shell line and scripts/ci/collect-parts.mjs, and
// asks scripts/ci/run-rls-suites.mjs for its list of suites. No database.

import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
type Step = Record<string, unknown> & {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
};
type Job = Record<string, unknown> & {
  needs?: string[];
  strategy?: { 'fail-fast': boolean; matrix: { part: number[] } };
  steps: Step[];
};
const { jobs } = parseYaml(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, Job>;
};
const ALWAYS = '${{ always() }}';
const NOT_CANCELLED = '${{ !cancelled() }}';
const RLS = 'scripts/ci/run-rls-suites.mjs';
const node = (...args: string[]) => {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const withRun = (id: string, text: string) =>
  jobs[id].steps.filter((s) => (s.run ?? '').includes(text));

describe.each([
  ['build-and-test', ['checks', 'tests'], 'tests', 'jest-'],
  ['rls-live-tests', ['rls-suites'], 'rls-suites', 'rls-'],
])('%s', (collector, parts, matrixJob, artifact) => {
  const last = jobs[collector];

  it('always runs, needs its parts, and no part can be skipped, left out or allowed to fail', () => {
    expect([last.if, last.needs]).toEqual([ALWAYS, parts]);
    for (const id of [collector, ...parts]) {
      expect(jobs[id]['continue-on-error']).toBeUndefined();
      for (const s of jobs[id].steps) expect(s['continue-on-error']).toBeUndefined();
      if (id !== collector) expect([jobs[id].if, jobs[id].needs]).toEqual([undefined, undefined]);
    }
    const { strategy } = jobs[matrixJob];
    expect(strategy?.['fail-fast']).toBe(false);
    expect(strategy?.matrix).toEqual({ part: strategy?.matrix.part.map((_, i) => i + 1) });
  });

  it('is red unless every part ended with success', () => {
    const [step] = last.steps;
    expect([step.if, step.env]).toEqual([ALWAYS, { NEEDS: '${{ toJSON(needs) }}' }]);
    const exit = (results: string[]) =>
      spawnSync('bash', ['-e', '-c', step.run ?? 'exit 0'], {
        env: {
          ...process.env,
          NEEDS: JSON.stringify(
            Object.fromEntries(parts.map((id, i) => [id, { result: results[i], outputs: {} }])),
          ),
        },
      }).status;
    const good = parts.map(() => 'success');
    expect(exit(good)).toBe(0);
    for (const bad of ['failure', 'cancelled', 'skipped', '']) {
      parts.forEach((id, i) => {
        const results = good.map((r, k) => (k === i ? bad : r));
        expect([id, bad, exit(results)]).not.toEqual([id, bad, 0]);
      });
    }
  });

  it('counts what each part hands over', () => {
    const [count] = withRun(collector, 'node scripts/ci/collect-parts.mjs parts');
    const down = last.steps.find((s) => (s.uses ?? '').startsWith('actions/download-artifact@'));
    expect([count.if, down?.if]).toEqual([NOT_CANCELLED, NOT_CANCELLED]);
    expect(down?.with).toEqual({ pattern: `${artifact}*`, path: 'parts', 'merge-multiple': true });
    const up = jobs[matrixJob].steps.find((s) =>
      (s.uses ?? '').startsWith('actions/upload-artifact@'),
    );
    expect([up?.if, up?.with?.name]).toEqual([NOT_CANCELLED, `${artifact}\${{ matrix.part }}`]);
    expect(String(up?.with?.path)).toMatch(/\/tests-\$\{\{ matrix\.part \}\}\.json$/);
  });
});

it('the parts are cut by the length of the matrix, and the list of test files is the whole one', () => {
  expect(withRun('tests', 'npm test')[0].run).toBe(
    'npm test --if-present -- --shard=${{ matrix.part }}/${{ strategy.job-total }} --json --outputFile="$RUNNER_TEMP/tests-${{ matrix.part }}.json"',
  );
  const [list] = withRun('checks', '--listTests');
  expect([list.if, list.run]).toEqual([
    NOT_CANCELLED,
    'mkdir parts && npx jest --listTests > parts/test-files.txt',
  ]);
  expect(withRun('rls-suites', RLS)[0].run).toBe(
    `node ${RLS} --part=\${{ matrix.part }}/\${{ strategy.job-total }}`,
  );
  expect(withRun('rls-live-tests', `node ${RLS} --list > parts/test-files.txt`)).toHaveLength(1);
});

it('every guard, lint, the type check, the build and the env check still run, with no if:', () => {
  const names = jobs.checks.steps.filter((s) => s.run && s.if === undefined).map((s) => s.name);
  expect(names).toEqual([
    'Guard against committed dist/',
    'R45 grep gate (no banned hostname in source)',
    'Install dependencies',
    'Vendor-name guard',
    'Vendor-name guard self-test',
    'Generate Prisma client',
    'Lint',
    'Lint control sources',
    'Type-check',
    'Build',
    'Env validation (simulated prod env)',
  ]);
});

it('the parts of the RLS suites hold each suite exactly once, whatever their number', () => {
  const list = (...args: string[]) =>
    node(RLS, '--list', ...args)
      .out.trim()
      .split('\n');
  const all = list();
  expect(all.length).toBeGreaterThan(250);
  for (const of of [1, 3, 4]) {
    const parts = Array.from({ length: of }, (_, i) => list(`--part=${i + 1}/${of}`));
    expect(parts.flat().sort()).toEqual([...all].sort());
  }
  for (const bad of ['--part=0/4', '--part=5/4', '--part=1', '--parts=1/4'])
    expect([bad, node(RLS, bad).status]).toEqual([bad, 1]);
});

describe('scripts/ci/collect-parts.mjs', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-parts-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (part: number, names: string[], failed: string[] = []) =>
    writeFileSync(
      join(dir, `tests-${part}.json`),
      JSON.stringify({
        success: failed.length === 0,
        numTotalTestSuites: names.length,
        numTotalTests: names.length,
        numPassedTests: names.length - failed.length,
        numFailedTests: failed.length,
        numPendingTests: 0,
        numTodoTests: 0,
        testResults: names.map((name) => ({
          name,
          status: failed.includes(name) ? 'failed' : 'passed',
        })),
      }),
    );
  const collect = (listed: string[]) => {
    writeFileSync(join(dir, 'test-files.txt'), listed.map((f) => `${f}\n`).join(''));
    return node('scripts/ci/collect-parts.mjs', dir);
  };

  it('is green when every listed file ran in exactly one part', () => {
    put(1, ['a']);
    put(2, ['b', 'c']);
    const { status, out } = collect(['a', 'b', 'c']);
    expect([status, out]).toEqual([
      0,
      expect.stringContaining('2 parts: 3 suites, 3 tests (3 passed'),
    ]);
  });

  it.each<[string, string[], string[], string[], string[], string]>([
    ['a file ran in no part', ['a', 'b', 'c'], ['a'], ['b'], [], 'ran in no part: c'],
    ['a file ran in two parts', ['a', 'b'], ['a'], ['a', 'b'], [], 'ran 2 times: a'],
    ['a file is not in the list', ['a'], ['a'], ['b'], [], 'not in the list: b'],
    ['the list is empty', [], [], [], [], 'the list names no test file'],
    ['a test failed', ['a', 'b'], ['a'], ['b'], ['b'], 'failed: b'],
  ])('is red when %s', (_what, listed, one, two, failed, says) => {
    put(1, one);
    put(2, two, failed);
    const { status, out } = collect(listed);
    expect([status, out]).toEqual([1, expect.stringContaining(says)]);
  });
});
