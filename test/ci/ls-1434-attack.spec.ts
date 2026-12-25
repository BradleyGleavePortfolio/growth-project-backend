// LS lens, round 1: breaks of the three heads, of the gate's inputs and of the cut file. Throwaway lane only.
import { spawn, spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createProbeCopy } from '../community/access/ls-1185-probe-copy';

const ROOT = join(__dirname, '..', '..');
const say = (s: string) => process.stdout.write(`LS1434 ${s}\n`);
const GUARD = 'test/ci/pr-run-supersede.spec.ts';
const cleanCopy = () => {
  const c = createProbeCopy();
  for (const f of ['ls-1434-probe-a.yml', 'ls-1434-probe-b.yml'])
    rmSync(join(c, '.github/workflows', f), { force: true });
  rmSync(join(c, 'test/ci/ls-1434-attack.spec.ts'), { force: true });
  return c;
};
type R = { passed: number; failed: string[]; out: string };
const jestIn = (root: string, spec: string, extra: string[] = []) =>
  new Promise<R>((done) => {
    const dir = mkdtempSync(join(tmpdir(), 'ls1434-'));
    const report = join(dir, 'r.json');
    const p = spawn(
      process.execPath,
      [require.resolve('jest/bin/jest'), '--runInBand', '--json', `--outputFile=${report}`, spec, ...extra],
      { cwd: root },
    );
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', () => {
      const j = JSON.parse(readFileSync(report, 'utf8'));
      rmSync(dir, { recursive: true, force: true });
      const all = j.testResults.flatMap((t: any) => t.assertionResults);
      done({
        passed: j.numPassedTests,
        failed: all.filter((a: any) => a.status === 'failed').map((a: any) => a.title),
        out,
      });
    });
  });

const PR = "github.event_name == 'pull_request' && github.event.pull_request.number";
const PUSH = "github.event_name == 'push' && github.run_attempt == '1' && 'main'";
const CANCEL = "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}";
const swap = (a: string, b: string) => (s: string) => {
  if (s.split(a).length !== 2) throw new Error(`not once: ${a}`);
  return s.replace(a, () => b);
};
const BREAKS: Array<[string, (s: string) => string]> = [
  ['PR number lost', swap(`${PR} || `, '')],
  ['push not asked', swap(PUSH, "github.run_attempt == '1' && 'main'")],
  ['attempt not asked', swap(PUSH, "github.event_name == 'push' && 'main'")],
  ['attempt turned round', swap("github.run_attempt == '1'", "github.run_attempt != '1'")],
  ['word main lost', swap(" && 'main'", '')],
  ['word main is a PR number', swap("&& 'main'", "&& '42'")],
  ['run id lost', swap(' || github.run_id }}', ' }}')],
  ['no cancel for a PR', swap(CANCEL, "${{ github.event_name == 'push' }}")],
  ['no cancel for a push', swap(CANCEL, "${{ github.event_name == 'pull_request' }}")],
  ['cancel for a run by hand or a schedule', swap(CANCEL, 'true')],
  ['push trigger wider', swap('  push:\n    branches: [main]', "  push:\n    branches: [main, 'release/**']")],
];

describe('LS1434 the guard', () => {
  it('stands green on the clean head and turns red for each break in each file', async () => {
    const files = ['ci.yml', 'codeql.yml', 'optional-checks.yml'];
    const holes: string[] = [];
    await Promise.all(
      files.map(async (f) => {
        const root = cleanCopy();
        const path = join(root, '.github/workflows', f);
        const orig = readFileSync(path, 'utf8');
        try {
          const clean = await jestIn(root, GUARD);
          say(`${f} clean: ${clean.passed} passed, ${clean.failed.length} red`);
          if (clean.failed.length) holes.push(`${f} clean is red`);
          for (const [name, change] of BREAKS) {
            writeFileSync(path, change(orig));
            const r = await jestIn(root, GUARD);
            const named = r.failed.filter((t) => !/carry exactly their block|not pinned below follows/.test(t));
            say(`${f} | ${name} | red ${r.failed.length} | besides pin and rule: ${named.map((t) => t.slice(0, 90)).join(' ## ') || 'none'}`);
            if (!r.failed.length) holes.push(`${f}: ${name}`);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }),
    );
    expect(holes).toEqual([]);
  }, 900000);

  it('look only: another workflow that takes the group of main by a job level or a short form group', async () => {
    const root = cleanCopy();
    const path = join(root, '.github/workflows/zz-other.yml');
    const job = '    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n';
    const forms: Array<[string, string]> = [
      ['static group', `name: z\non: { push: { branches: [main] } }\nconcurrency: { group: ci-pr-main, cancel-in-progress: true }\njobs:\n  a:\n${job}`],
      ['short form', `name: z\non: { push: { branches: [main] } }\nconcurrency: ci-pr-main\njobs:\n  a:\n${job}`],
      ['job level', `name: z\non: { push: { branches: [main] } }\njobs:\n  a:\n    concurrency: { group: ci-pr-main, cancel-in-progress: true }\n${job}`],
    ];
    try {
      for (const [n, y] of forms) {
        writeFileSync(path, y);
        const r = await jestIn(root, GUARD);
        say(`other workflow, ${n}: red ${r.failed.length} ${r.failed.map((t) => t.slice(0, 80)).join(' ## ')}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300000);
});

describe('LS1434 the release gate on a cancelled run', () => {
  const REPO = 'acme/backend';
  const SHA = 'c23b9d9f3fcc106b92c061ceb7d04d7ec53038d7';
  const WF = '.github/workflows/';
  const JOBS = ['build-and-test', 'rls-floor-guard', 'rls-live-tests', 'mwb-3-live-tests'];
  type Run = { n: number; c: string | null; s?: string; ev?: string; br?: string; at?: number; jobs?: Record<string, string> };
  /** true when the gate calls ci.yml OK for the commit. */
  const gate = (runs: Run[]): [boolean, string] => {
    const dir = mkdtempSync(join(tmpdir(), 'ls1434-gate-'));
    try {
      const serve = (p: string, b: unknown) =>
        writeFileSync(join(dir, p.replace(/\//g, '__').replace(/\?/g, '_Q_').replace(/&/g, '_A_').replace(/=/g, '_E_')), JSON.stringify(b));
      serve(`repos/${REPO}/actions/runs?head_sha=${SHA}&per_page=100`, {
        workflow_runs: runs.map((r) => ({
          id: 1000 + r.n, run_number: r.n, run_attempt: r.at ?? 1, path: `${WF}ci.yml`, head_sha: SHA,
          status: r.s ?? 'completed', conclusion: r.c, event: r.ev ?? 'push', head_branch: r.br ?? 'main',
          html_url: 'https://example.com/run', repository: { full_name: REPO }, head_repository: { full_name: REPO },
        })),
      });
      for (const r of runs)
        serve(`repos/${REPO}/actions/runs/${1000 + r.n}/jobs?per_page=100`, {
          jobs: JOBS.map((name) => ({ name, status: 'completed', conclusion: r.jobs?.[name] ?? 'success' })),
        });
      writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\nexec bash "${join(ROOT, 'test/ci/fixtures/fake-gh.sh')}" "$@"\n`);
      chmodSync(join(dir, 'gh'), 0o755);
      const r = spawnSync('bash', [join(ROOT, 'scripts/ci/release-evidence-gate.sh')], {
        encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH ?? ''}`, FAKE_GH_DIR: dir, GH_REPO: REPO, RELEASE_SHA: SHA, DISPATCH_SHA: SHA, OUT_DIR: join(dir, 'out') },
      });
      const out = `${r.stdout}\n${r.stderr}`;
      return [/gate: OK \.github\/workflows\/ci\.yml run/.test(out), out.split('\n').filter((l) => /error|OK/.test(l)).join(' / ').slice(0, 260)];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it.each<[string, Run[], boolean]>([
    ['a green push run', [{ n: 90, c: 'success' }], true],
    ['the newest commit taken out by an older push that came last', [{ n: 90, c: 'cancelled' }], false],
    ['the same run green on attempt 1, cancelled on attempt 2', [{ n: 90, c: 'cancelled', at: 2 }], false],
    ['a green push run, then a run by hand on main that was cancelled', [{ n: 90, c: 'success' }, { n: 91, c: 'cancelled', ev: 'workflow_dispatch' }], false],
    ['a cancelled push run and a green run by hand on another branch at the commit', [{ n: 90, c: 'cancelled' }, { n: 91, c: 'success', ev: 'workflow_dispatch', br: 'old-commit' }], false],
    ['only a green run by hand on another branch', [{ n: 91, c: 'success', ev: 'workflow_dispatch', br: 'old-commit' }], false],
    ['a cancelled push run and the green pull request run of the same commit', [{ n: 90, c: 'cancelled' }, { n: 91, c: 'success', ev: 'pull_request' }], false],
    ['a cancelled push run, then a green run by hand on main', [{ n: 90, c: 'cancelled' }, { n: 91, c: 'success', ev: 'workflow_dispatch' }], true],
    ['a cancelled push run started again, still waiting', [{ n: 90, c: null, s: 'queued', at: 2 }], false],
    ['a run that calls itself green with one job cancelled', [{ n: 90, c: 'success', jobs: { 'rls-live-tests': 'cancelled' } }], false],
    ['a run that calls itself green with one job skipped', [{ n: 90, c: 'success', jobs: { 'build-and-test': 'skipped' } }], false],
  ])('%s', (name, runs, open) => {
    const [ok, out] = gate(runs);
    say(`gate | ${name} | ${ok ? 'OPEN' : 'closed'} | ${out}`);
    expect(ok).toBe(open);
  });
});

describe('LS1434 the cut file still bites', () => {
  const A = 'test/community/access/';
  const edit = (root: string, f: string, change: (s: string) => string) => {
    const p = join(root, A, f);
    const was = readFileSync(p, 'utf8');
    writeFileSync(p, change(was));
    return () => writeFileSync(p, was);
  };
  const DIRECT = "['direct', 'export const read = (prisma: any) => prisma.communityMessage.findMany({});']";
  it('a harmless source, a mutation that changes nothing and a contract that lost its bite each turn their case red', async () => {
    const run = async (name: string, f: string, spec: string, t: string, change: (s: string) => string) => {
      const root = cleanCopy();
      try {
        edit(root, f, change);
        const r = await jestIn(root, `${A}${spec}`, ['-t', t]);
        say(`bite | ${name} | red: ${r.failed.join(' ## ') || 'NONE'} (passed ${r.passed})`);
        return r.failed.length;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const red = [
      await run('direct reads nothing', 'ls-1185-bite-contract.ts', 'ls-1185-bite-read-forms.spec.ts', 'unregistered direct read',
        swap(DIRECT, "['direct', 'export const read = 1;']")),
      await run('incoming block stays', 'ls-1185-bite-contract.ts', 'ls-1185-bite-blocks-and-raw-reads.spec.ts', 'incoming block removed',
        swap("'where: { blocker_id: viewerId },'", "'where: { OR: [{ blocker_id: viewerId }, { blocked_id: viewerId }] },'")),
      await run('the contract holds nothing', 'member-content-access.spec.ts', 'ls-1185-bite-registered-rules.spec.ts', 'ban/departure guard',
        () => "it('nothing', () => undefined);\n"),
    ];
    expect(red).toEqual([1, 1, 1]);
  }, 600000);

  it('the list case sees a control left out, doubled or commented out', async () => {
    const root = cleanCopy();
    const spec = `${A}ls-1185-bite-registered-rules.spec.ts`;
    const list = ['-t', 'eleven controls'];
    const forms = 'ls-1185-bite-read-forms.spec.ts';
    const seen: Array<[string, number]> = [];
    const go = async (name: string, change: (s: string) => string) => {
      const undo = edit(root, forms, change);
      const r = await jestIn(root, spec, list);
      undo();
      say(`list | ${name} | red ${r.failed.length} passed ${r.passed}`);
      seen.push([name, r.failed.length]);
    };
    try {
      await go('untouched', (s) => s);
      await go('left out', swap("'direct', ", ''));
      await go('doubled', swap("'direct', ", "'direct', 'raw query', "));
      await go('commented out', swap("'direct', ", "/* 'direct', */ "));
      expect(seen.map(([, n]) => n)).toEqual([0, 1, 1, 1]);
      await go('look only: the whole file skipped', swap('describe(', 'describe.skip('));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300000);
});
