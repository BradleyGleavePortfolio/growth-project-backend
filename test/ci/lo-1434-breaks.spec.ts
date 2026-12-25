// LO lens, growth-project-backend#1434 round 1: each condition of the three new blocks undone alone, in the real file
// of a copy of the repository, and the guard (pr-run-supersede.spec.ts) run there. Throwaway, never merged.
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createProbeCopy } from '../community/access/ls-1185-probe-copy';

type Ran = { failed: string[]; passed: number };
function guard(root: string, spec = 'test/ci/pr-run-supersede.spec.ts', t?: string): Ran {
  const out = mkdtempSync(join(tmpdir(), 'lo1434-'));
  try {
    const report = join(out, 'r.json');
    const run = spawnSync(
      process.execPath,
      [
        require.resolve('jest/bin/jest'),
        '--runInBand',
        '--json',
        `--outputFile=${report}`,
        spec,
        ...(t ? ['-t', t] : []),
      ],
      { cwd: root, encoding: 'utf8', timeout: 110000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (run.error) throw run.error;
    const r = JSON.parse(readFileSync(report, 'utf8'));
    const all = r.testResults.flatMap((x: any) => x.assertionResults);
    if (!all.length) throw new Error(`no test ran: ${run.stderr.slice(0, 800)}`);
    return {
      failed: all.filter((a: any) => a.status === 'failed').map((a: any) => a.title),
      passed: all.filter((a: any) => a.status === 'passed').length,
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const N = "github.event_name == 'pull_request' && github.event.pull_request.number";
const G = /^( {2}group: .*)$/m;
const C = /^( {2}cancel-in-progress: .*)$/m;
const inLine = (re: RegExp, from: string, to: string) => (s: string) =>
  s.replace(re, (l) => {
    if (!l.includes(from)) throw new Error(`"${from}" is not in ${l}`);
    return l.replace(from, to);
  });
const EXACT = 'carry exactly their block';
const RULE = 'follows the rule';
const PR = 'two runs of one PR share a group';
const MAIN = 'two pushes on main share one group';
const HAND = 'a run by hand and a scheduled run have a group of their own';
const AGAIN = 'a push run that is started again has a group of its own';
const NOPR = 'no push, on main or on another branch, ever cancels';
const SAME = 'no two workflows can compute the same group';
const GATE = 'the release gate inputs are unchanged';

/** name, the change, the evaluated case that must name it besides the exact text. */
const BREAKS: Array<[string, (s: string) => string, string[]]> = [
  ['PR number replaced by the run id', inLine(G, 'github.event.pull_request.number', 'github.run_id'), [EXACT, RULE, PR]],
  ['PR number replaced by the word main', inLine(G, 'github.event.pull_request.number', "'main'"), [EXACT, RULE, PR, NOPR]],
  ['pull_request not asked', inLine(G, N, 'github.event.pull_request.number'), [EXACT]],
  ['push not asked', inLine(G, "github.event_name == 'push' && ", ''), [EXACT, RULE, HAND]],
  ['attempt not asked', inLine(G, "github.run_attempt == '1' && ", ''), [EXACT, RULE, AGAIN]],
  ['attempt asked the wrong way round', inLine(G, "run_attempt == '1'", "run_attempt != '1'"), [EXACT, RULE, MAIN, AGAIN]],
  ['main replaced by the branch name', inLine(G, "'main'", 'github.ref_name'), [EXACT, RULE]],
  ['main replaced by the commit', inLine(G, "'main'", 'github.sha'), [EXACT, MAIN]],
  ['run id at the end lost', inLine(G, ' || github.run_id }}', ' }}'), [EXACT, RULE, HAND, AGAIN]],
  ['cancel: pull_request lost', inLine(C, "github.event_name == 'pull_request' || ", ''), [EXACT, RULE, PR]],
  ['cancel: push lost', inLine(C, " || github.event_name == 'push'", ''), [EXACT, RULE, MAIN]],
  ['cancel: always', (s) => s.replace(C, '  cancel-in-progress: true'), [EXACT, RULE, HAND]],
  ['cancel: never', (s) => s.replace(C, '  cancel-in-progress: false'), [EXACT, RULE, PR, MAIN]],
  ['push on every branch', inLine(/^ {4}branches: \[main\]$/m, '[main]', "[main, 'release/*']"), [RULE]],
  ['no block', (s) => s.replace(/^concurrency:\n.*\n.*\n/m, ''), [EXACT, RULE, MAIN]],
];

describe('LO 1434: each condition undone alone', () => {
  const FILES = ['ci.yml', 'codeql.yml', 'optional-checks.yml'];
  let root = '';
  beforeAll(() => {
    root = createProbeCopy();
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('control: the copy as it is, and with one more comment line, is green', () => {
    expect(guard(root).failed).toEqual([]);
    const at = join(root, '.github/workflows/ci.yml');
    const was = readFileSync(at, 'utf8');
    writeFileSync(at, was.replace('concurrency:\n', '# one more line\nconcurrency:\n'));
    try {
      expect(guard(root).failed).toEqual([]);
    } finally {
      writeFileSync(at, was);
    }
  }, 240000);

  it.each(FILES.flatMap((f) => BREAKS.map(([n, c, w]) => [f, n, c, w] as const)))(
    '%s: %s',
    (f, name, change, want) => {
      const at = join(root, '.github/workflows', f);
      const was = readFileSync(at, 'utf8');
      const now =
        name === 'push on every branch'
          ? was.replace(/( {2}push:\n {4}branches: )\[main\]/, "$1[main, 'release/*']")
          : change(was);
      expect(now).not.toBe(was);
      writeFileSync(at, now);
      try {
        const { failed, passed } = guard(root);
        process.stdout.write(
          `LO-BREAK ${f} | ${name} | red ${failed.length} of ${failed.length + passed} | ${failed.map((x) => x.slice(0, 74)).join(' ; ')}\n`,
        );
        expect(want.filter((w) => !failed.some((x) => x.includes(w)))).toEqual([]);
      } finally {
        writeFileSync(at, was);
      }
    },
    120000,
  );

  it('two of the three heads with one prefix: a push on main would take out another workflow', () => {
    const at = join(root, '.github/workflows/codeql.yml');
    const was = readFileSync(at, 'utf8');
    writeFileSync(at, was.replace('group: codeql-pr-', 'group: ci-pr-'));
    try {
      const { failed } = guard(root);
      process.stdout.write(`LO-BREAK one prefix | ${failed.map((x) => x.slice(0, 74)).join(' ; ')}\n`);
      for (const w of [EXACT, SAME, MAIN]) expect(failed.some((x) => x.includes(w))).toBe(true);
    } finally {
      writeFileSync(at, was);
    }
  }, 120000);

  it('the run of main left out for a path: the release gate would wait for ever', () => {
    const at = join(root, '.github/workflows/ci.yml');
    const was = readFileSync(at, 'utf8');
    writeFileSync(at, was.replace('branches: [main]\n', "branches: [main]\n    paths-ignore: ['docs/**']\n"));
    try {
      const { failed } = guard(root);
      process.stdout.write(`LO-BREAK paths-ignore | ${failed.map((x) => x.slice(0, 74)).join(' ; ')}\n`);
      for (const w of [GATE, RULE]) expect(failed.some((x) => x.includes(w))).toBe(true);
    } finally {
      writeFileSync(at, was);
    }
  }, 120000);
});

describe('LO 1434: the case that holds the two lists against the three files', () => {
  const D = 'test/community/access/';
  const RULES = `${D}ls-1185-bite-registered-rules.spec.ts`;
  const FORMS = `${D}ls-1185-bite-read-forms.spec.ts`;
  const BLOCKS = `${D}ls-1185-bite-blocks-and-raw-reads.spec.ts`;
  const CONTRACT = `${D}ls-1185-bite-contract.ts`;
  let root = '';
  beforeAll(() => {
    root = createProbeCopy();
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const list = () => guard(root, RULES, 'each of the eleven controls');
  const sub = (from: string, to: string) => (s: string) => {
    if (!s.includes(from)) throw new Error(`"${from}" is not there`);
    return s.replace(from, to);
  };
  it('control: green as it is', () => {
    expect(list()).toEqual({ failed: [], passed: 1 });
  }, 120000);
  it.each<[string, string, (s: string) => string]>([
    ['a name left out', FORMS, sub("'direct', ", '')],
    ['a name in two files', BLOCKS, sub("'raw query', ", "'raw query', 'direct', ")],
    ['a name twice in one file', FORMS, sub("'direct', ", "'direct', 'direct', ")],
    ['a name only in a comment', FORMS, sub("'direct', ", "/* 'direct', */ ")],
    ['a twelfth control that no file runs', CONTRACT, sub("  ['direct',", "  ['brand new', 'export const read = 1;'],\n  ['direct',")],
  ])('%s turns it red', (_n, f, change) => {
    const was = readFileSync(join(root, f), 'utf8');
    writeFileSync(join(root, f), change(was));
    try {
      expect(list().failed).toHaveLength(1);
    } finally {
      writeFileSync(join(root, f), was);
    }
  }, 120000);
  it('a fourth bite file turns it red', () => {
    const f = join(root, `${D}ls-1185-bite-fourth.spec.ts`);
    writeFileSync(f, "it('nothing', () => undefined);\n");
    try {
      expect(list().failed).toHaveLength(1);
    } finally {
      rmSync(f);
    }
  }, 120000);
});
