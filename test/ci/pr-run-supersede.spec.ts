// CI-SUPERSEDED-BE: a new commit on a pull request cancels that pull request's
// older workflow runs.
// MAIN-QUEUE-BE (12-25): a new push on main cancels the older runs of main, the
// waiting ones and one that still runs. A schedule, a run by hand and a push run
// that is started again are never grouped, queued behind another run or cancelled.
//
// Why: the account's GitHub Actions run at the 20-job cap. An older head's runs
// hold runner slots that the newest head needs, and after a bundle of merges the
// newest commit of main holds everything of the older ones.
//
// The rule, for every workflow whose on: includes pull_request:
//   concurrency:
//     group: <prefix>-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.event_name == 'push' && github.run_attempt == '1' && 'main' || github.run_id }}
//     cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}
// A pull_request run joins its pull request's group and cancels the older run
// there. A push joins the one group "main" of its workflow and cancels the older
// run there; it runs on main alone, which the rule holds too. Any other event
// gets a group of its own run id, so it shares a group with nothing, and so does
// a push run that is started again (attempt 2 or later): starting an old commit
// again must never take out the newest run of main.
// A group keyed on github.ref is refused: it would put the runs by hand and the
// runs started again into the group of main.
//
// pr-size-labeler is the one shape difference. pascalgn/size-label-action
// v0.5.4 labels only on opened, synchronize and reopened; for edited it logs
// "Action will be ignored" and does nothing (index.js at the tag). So an
// edited run takes a group of its own run id too: a title edit must never
// cancel the labelling run of a new commit.
//
// FAST-TESTS-BE: ci.yml carries the same rule on each of its jobs instead of on the
// whole workflow. Its two collecting jobs always run, so a block for the workflow
// would hold the new run until the old collecting jobs had a machine. onEachJob()
// reads the rule back as one block, so everything below holds for ci.yml too.
//
// Nine workflows had a group before this change; each is pinned exactly as it
// is, so a later edit to any of them is seen here.
//
// The blocks are read as text and also evaluated for every event each workflow
// runs on, by a small evaluator for the part of GitHub's expression syntax the
// blocks use (context paths, 'strings', ==, !=, !, &&, ||, parentheses), with
// GitHub's rules: && and || return an operand, a missing property is null, and
// strings compare without case.
//
// Seen live on b#1267: its body names an older head's cancelled ci.yml run and
// the newer head's run that went on to completion.
//
// CI-OPTIONAL-BE: the five checks that are not required live in
// optional-checks.yml and run once per pull request, when it is ready, not on
// every push to it. The second describe below pins which checks each event
// starts in both files, and that the release gate does not see the new file.

import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const DIR = join(ROOT, '.github', 'workflows');

type Step = { name?: string; uses?: string; run?: string };
type Job = {
  name?: string;
  if?: unknown;
  strategy?: { matrix?: Record<string, unknown> };
  steps?: Step[];
  [key: string]: unknown;
};
type Workflow = {
  name?: string;
  permissions?: unknown;
  on?: unknown;
  true?: unknown; // a YAML 1.1 reader may turn a bare `on:` key into true
  concurrency?: unknown;
  jobs?: Record<string, Job>;
};

const CANCEL_ON_PR = "${{ github.event_name == 'pull_request' }}";
const CANCEL_ON_PR_OR_PUSH =
  "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}";
const PR_NUMBER = "github.event_name == 'pull_request' && github.event.pull_request.number";
const PUSH_ON_MAIN = "github.event_name == 'push' && github.run_attempt == '1' && 'main'";
const groupOf = (prefix: string, ...parts: string[]) => `${prefix}\${{ ${parts.join(' || ')} }}`;
const bothRules = (prefix: string) => ({
  group: groupOf(prefix, PR_NUMBER, PUSH_ON_MAIN, 'github.run_id'),
  cancel: CANCEL_ON_PR_OR_PUSH,
});

/** The workflows in which a newer push on main takes the older runs of main out. */
const ON_MAIN = ['ci.yml', 'codeql.yml', 'optional-checks.yml'];

/** The workflows that carry the per-PR block, with their exact blocks. */
const SUPERSEDED: Record<string, { group: string; cancel: string }> = {
  'ci.yml': bothRules('ci-pr-'),
  'codeql.yml': bothRules('codeql-pr-'),
  'pr-size-labeler.yml': {
    group:
      "pr-size-${{ github.event_name == 'pull_request' && github.event.action != 'edited' && github.event.pull_request.number || github.run_id }}",
    cancel: CANCEL_ON_PR,
  },
  'optional-checks.yml': bothRules('optional-checks-pr-'),
};

/** Workflows that already had a group at 27be6474, pinned as they are. */
const PINNED: Record<string, { group: string; cancel: boolean }> = {
  'danger.yml': { group: 'danger-${{ github.ref }}', cancel: true },
  'dependency-audit.yml': { group: 'dependency-audit-${{ github.ref }}', cancel: true },
  'h4-readiness.yml': { group: 'h4-readiness-${{ github.ref }}', cancel: true },
  'infra-lint.yml': { group: 'infra-lint-${{ github.ref }}', cancel: true },
  'migration-dry-run.yml': { group: 'migration-dry-run-${{ github.ref }}', cancel: true },
  'migration-order.yml': { group: 'migration-order-${{ github.ref }}', cancel: true },
  'r100-quality-gate.yml': { group: 'r100-quality-gate-${{ github.ref }}', cancel: true },
  'sbom.yml': { group: 'sbom-${{ github.ref }}', cancel: false },
  'schema-parity.yml': { group: 'schema-parity-${{ github.ref }}', cancel: true },
};

const workflowFiles = () =>
  readdirSync(DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
const parseWorkflow = (f: string) => parseYaml(readFileSync(join(DIR, f), 'utf8')) as Workflow;
const ALWAYS = '${{ always() }}';
/** The jobs of ci.yml that only collect the parts; they have no group. */
const COLLECTING = ['build-and-test', 'rls-live-tests'];
/** The one block that every other job carries, its own id (and part) at the end of the group. */
function onEachJob(jobs: Record<string, Job>): unknown {
  const blocks = Object.entries(jobs)
    .filter(([id]) => !COLLECTING.includes(id))
    .map(([id, j]) => {
      const { group = '', ...rest } = (j.concurrency ?? {}) as { group?: string };
      const tail = j.strategy ? `-${id}-\${{ matrix.part }}` : `-${id}`;
      return group.endsWith(tail)
        ? JSON.stringify({ group: group.slice(0, -tail.length), ...rest })
        : 'none';
    });
  return new Set(blocks).size === 1 && blocks[0] !== 'none' ? JSON.parse(blocks[0]) : undefined;
}
const readWorkflow = (f: string): Workflow => {
  const wf = parseWorkflow(f);
  if (f !== 'ci.yml') return wf;
  const { jobs = {}, ...head } = wf;
  return { ...head, concurrency: onEachJob(jobs), jobs };
};
const triggers = (wf: Workflow): Record<string, unknown> => {
  const on = wf.on ?? wf.true;
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [String(e), null]));
  return on && typeof on === 'object' ? (on as Record<string, unknown>) : {};
};
const runsOnPullRequest = (wf: Workflow) => 'pull_request' in triggers(wf);
const block = (wf: Workflow) =>
  wf.concurrency && typeof wf.concurrency === 'object'
    ? (wf.concurrency as Record<string, unknown>)
    : undefined;

/** The pull_request actions a workflow runs on (GitHub's default when no types). */
function prActions(wf: Workflow): string[] {
  const pr = triggers(wf).pull_request as { types?: string[] } | null | undefined;
  return pr?.types ?? ['opened', 'synchronize', 'reopened'];
}

// ---- a small evaluator for GitHub expressions --------------------------------

type Value = string | number | boolean | null;
type Context = { github: Record<string, unknown> };

function tokenize(src: string): string[] {
  const re = /\s*(==|!=|&&|\|\||!|\(|\)|'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_.-]*)/y;
  const out: string[] = [];
  let i = 0;
  while (src.slice(i).trim() !== '') {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error(`cannot read the expression at "${src.slice(i)}"`);
    out.push(m[1]);
    i = re.lastIndex;
  }
  return out;
}

function evaluate(src: string, ctx: Context): Value {
  const toks = tokenize(src);
  let p = 0;
  const truthy = (v: Value) => v !== null && v !== false && v !== 0 && v !== '';
  const lookup = (path: string): Value => {
    if (path === 'true' || path === 'false') return path === 'true';
    if (path === 'null') return null;
    let cur: unknown = ctx;
    for (const key of path.split('.')) {
      cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[key] : undefined;
    }
    return cur === undefined ? null : (cur as Value);
  };
  const equal = (a: Value, b: Value) =>
    typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const primary = (): Value => {
    const t = toks[p++];
    if (t === undefined) throw new Error(`expression ends early: ${src}`);
    if (t === '!') return !truthy(primary());
    if (t === '(') {
      const v = or();
      if (toks[p++] !== ')') throw new Error(`missing ) in ${src}`);
      return v;
    }
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^[A-Za-z_]/.test(t)) return lookup(t);
    throw new Error(`unexpected "${t}" in ${src}`);
  };
  const comparison = (): Value => {
    let v = primary();
    while (toks[p] === '==' || toks[p] === '!=') {
      const op = toks[p++];
      const r = primary();
      v = op === '==' ? equal(v, r) : !equal(v, r);
    }
    return v;
  };
  const and = (): Value => {
    let v = comparison();
    while (toks[p] === '&&') {
      p++;
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  };
  const or = (): Value => {
    let v = and();
    while (toks[p] === '||') {
      p++;
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  };
  const v = or();
  if (p !== toks.length) throw new Error(`unread tokens in ${src}`);
  return v;
}

/** A string with ${{ }} parts, as GitHub turns it into the group name. */
const interpolate = (s: string, ctx: Context) =>
  s.replace(/\$\{\{([^}]*)\}\}/g, (_, e: string) => {
    const v = evaluate(e, ctx);
    return v === null ? '' : String(v);
  });
/** cancel-in-progress: a YAML boolean, or one whole ${{ }} expression. */
function cancelValue(raw: unknown, ctx: Context): boolean {
  if (typeof raw === 'boolean') return raw;
  const m = typeof raw === 'string' ? /^\$\{\{(.*)\}\}$/.exec(raw.trim()) : null;
  if (!m)
    throw new Error(`cancel-in-progress is neither a boolean nor one expression: ${String(raw)}`);
  const v = evaluate(m[1], ctx);
  return v !== null && v !== false && v !== 0 && v !== '';
}

const prRun = (runId: string, pr: number, action: string, draft = false): Context => ({
  github: {
    event_name: 'pull_request',
    run_id: runId,
    run_attempt: '1',
    ref: `refs/pull/${pr}/merge`,
    head_ref: 'feature/x',
    event: { action, pull_request: { number: pr, draft } },
  },
});
const otherRun = (runId: string, event: string, attempt = '1', branch = 'main'): Context => ({
  github: {
    event_name: event,
    run_id: runId,
    run_attempt: attempt,
    ref: `refs/heads/${branch}`,
    head_ref: '',
    event: {},
  },
});

/** [group, cancel-in-progress] GitHub would compute for one run of a workflow. */
function computed(wf: Workflow, ctx: Context): [string, boolean] {
  const b = block(wf);
  if (!b) throw new Error('no top-level concurrency block');
  return [interpolate(String(b.group), ctx), cancelValue(b['cancel-in-progress'], ctx)];
}

// ---- the rule ----------------------------------------------------------------

/** Every way a pull_request workflow's block breaks the rule (empty = follows it). */
function ruleBreaks(f: string, wf: Workflow): string[] {
  const b = block(wf);
  if (!b) return [`${f}: no top-level concurrency block`];
  const out: string[] = [];
  const keys = Object.keys(wf);
  if (!(keys.indexOf('concurrency') < keys.indexOf('jobs')))
    out.push(`${f}: block is not above jobs:`);
  if (Object.keys(b).sort().join(',') !== 'cancel-in-progress,group') {
    out.push(`${f}: block keys are ${Object.keys(b).join(',')}`);
  }
  const group = typeof b.group === 'string' ? b.group : '';
  if (!group.includes('github.event.pull_request.number')) out.push(`${f}: group has no PR number`);
  if (!/\|\|\s*github\.run_id\s*\}\}$/.test(group))
    out.push(`${f}: group does not fall back to github.run_id`);
  if (/\bgithub\.(head_)?ref/.test(group))
    out.push(`${f}: group reads github.ref or github.head_ref`);
  const on = triggers(wf);
  if (b['cancel-in-progress'] !== ('push' in on ? CANCEL_ON_PR_OR_PUSH : CANCEL_ON_PR)) {
    out.push(`${f}: cancel-in-progress is ${JSON.stringify(b['cancel-in-progress'])}`);
  }
  for (const ev of Object.keys(on).filter((e) => e !== 'pull_request' && e !== 'push')) {
    const [g1, c1] = computed(wf, otherRun('1001', ev));
    const [g2] = computed(wf, otherRun('1002', ev));
    if (g1 === g2) out.push(`${f}: two ${ev} runs share the group ${g1}`);
    if (c1) out.push(`${f}: a ${ev} run cancels another run`);
  }
  if (!('push' in on)) return out;
  if (JSON.stringify(on.push) !== '{"branches":["main"]}')
    out.push(`${f}: a push on something else than main joins the group of main`);
  const [older] = computed(wf, otherRun('1003', 'push'));
  const [newer, takesOut] = computed(wf, otherRun('1004', 'push'));
  if (older !== newer || !takesOut)
    out.push(`${f}: a newer push on main leaves the older run of main in the line`);
  if (computed(wf, otherRun('1003', 'push', '2'))[0] === newer)
    out.push(`${f}: a push run started again joins the group ${newer}`);
  return out;
}

describe('a newer commit cancels the older runs of its pull request, a newer push on main those of main; scheduled and manual runs are never grouped', () => {
  const files = workflowFiles();
  const prWorkflows = files.filter((f) => runsOnPullRequest(readWorkflow(f)));

  it('every workflow that runs on pull_request has a top-level concurrency block', () => {
    expect(prWorkflows.filter((f) => !block(readWorkflow(f)))).toEqual([]);
  });

  it('ci.yml, codeql.yml, pr-size-labeler.yml and optional-checks.yml carry exactly their block', () => {
    const got = Object.fromEntries(
      Object.keys(SUPERSEDED).map((f) => {
        const b = block(readWorkflow(f));
        return [f, b ? { group: b.group, cancel: b['cancel-in-progress'] } : 'no block'];
      }),
    );
    expect(got).toEqual(SUPERSEDED);
    for (const f of Object.keys(SUPERSEDED)) expect(prWorkflows).toContain(f);
    const ci = parseWorkflow('ci.yml');
    expect(ci.concurrency).toBeUndefined();
    for (const id of COLLECTING) expect(ci.jobs?.[id].concurrency).toBeUndefined();
  });

  it('every pull_request workflow not pinned below follows the rule (PR number, main for a first push, run_id fallback, no github.ref, cancel only on pull_request and push)', () => {
    const breaks = prWorkflows
      .filter((f) => !(f in PINNED))
      .flatMap((f) => ruleBreaks(f, readWorkflow(f)));
    expect(breaks).toEqual([]);
  });

  it('the nine workflows that were already grouped keep their group and cancel value', () => {
    const got = Object.fromEntries(
      Object.keys(PINNED).map((f) => {
        const b = block(readWorkflow(f));
        return [f, b ? { group: b.group, cancel: b['cancel-in-progress'] } : 'no block'];
      }),
    );
    expect(got).toEqual(PINNED);
    for (const f of Object.keys(PINNED)) expect(prWorkflows).toContain(f);
  });

  it('evaluated: two runs of one PR share a group and the newer cancels; another PR or another workflow never shares it', () => {
    for (const f of Object.keys(SUPERSEDED)) {
      const wf = readWorkflow(f);
      const prefix = String(block(wf)?.group ?? '').split('${{')[0];
      const [older, cOlder] = computed(wf, prRun('2001', 42, 'synchronize'));
      const [newer, cNewer] = computed(wf, prRun('2002', 42, 'synchronize'));
      expect([f, older, cOlder]).toEqual([f, `${prefix}42`, true]);
      expect([f, newer, cNewer]).toEqual([f, `${prefix}42`, true]);
      for (const action of prActions(wf).filter((a) => a !== 'edited')) {
        expect([f, computed(wf, prRun('2003', 42, action))]).toEqual([f, [`${prefix}42`, true]]);
      }
      expect(computed(wf, prRun('2004', 43, 'synchronize'))[0]).toBe(`${prefix}43`);
    }
    // One PR's runs of different workflows never share a group.
    const groups = Object.keys(SUPERSEDED).map(
      (f) => computed(readWorkflow(f), prRun('2001', 42, 'synchronize'))[0],
    );
    expect(new Set(groups).size).toBe(groups.length);
  });

  const blocks = ON_MAIN.map((f) => {
    const wf = readWorkflow(f);
    return { f, wf, prefix: String(block(wf)?.group ?? '').split('${{')[0] };
  });

  it('evaluated: two pushes on main share one group of their workflow and the newer cancels the older', () => {
    for (const { f, wf, prefix } of blocks) {
      for (const run of ['3001', '3002']) {
        expect([f, computed(wf, otherRun(run, 'push'))]).toEqual([f, [`${prefix}main`, true]]);
      }
    }
    expect(new Set(blocks.map(({ prefix }) => prefix)).size).toBe(ON_MAIN.length);
  });

  it('evaluated: a run by hand and a scheduled run have a group of their own and cancel nothing', () => {
    const seen = blocks.flatMap(({ f, wf, prefix }) =>
      Object.keys(triggers(wf))
        .filter((ev) => ev !== 'pull_request' && ev !== 'push')
        .map((ev) => {
          const at = `${f} ${ev}`;
          expect([at, computed(wf, otherRun('3003', ev))]).toEqual([at, [`${prefix}3003`, false]]);
          return at;
        }),
    );
    expect(seen).toEqual([
      'ci.yml workflow_dispatch',
      'codeql.yml schedule',
      'optional-checks.yml workflow_dispatch',
    ]);
  });

  it('evaluated: a push run that is started again has a group of its own, so an old commit never takes out the newest run of main', () => {
    for (const { f, wf, prefix } of blocks) {
      for (const attempt of ['2', '3', '11']) {
        const [again] = computed(wf, otherRun('3001', 'push', attempt));
        expect([f, attempt, again]).toEqual([f, attempt, `${prefix}3001`]);
      }
    }
  });

  it('evaluated: no push, on main or on another branch, ever cancels a check of a pull request of any number', () => {
    for (const { f, wf, prefix } of blocks) {
      const pushes = ['main', 'feature/x', '42', 'refs/pull/42/merge'].flatMap((branch) =>
        ['1', '2'].map((attempt) => computed(wf, otherRun('51835623811', 'push', attempt, branch))),
      );
      for (const pr of [1, 42, 1431, 99999]) {
        const [group] = computed(wf, prRun('2005', pr, 'synchronize'));
        expect([f, group]).toEqual([f, `${prefix}${pr}`]);
        expect(pushes.filter(([g]) => g === group)).toEqual([]);
      }
      // And a push on another branch starts none of the three at all.
      expect(starts(f, { event: 'push', branch: 'feature/x' })).toEqual([]);
    }
  });

  it('pr-size-labeler: an edited run never joins the PR group, so a title edit cannot cancel the labelling run of a new commit', () => {
    const wf = readWorkflow('pr-size-labeler.yml');
    expect(prActions(wf)).toEqual(['opened', 'synchronize', 'reopened', 'edited']);
    // The action this exception rests on (it labels only opened, synchronize, reopened).
    const steps = JSON.stringify(wf.jobs?.['size-label']);
    expect(steps).toContain('pascalgn/size-label-action@v0.5.4');
    const [labelling] = computed(wf, prRun('4001', 42, 'synchronize'));
    const [edited, cEdited] = computed(wf, prRun('4002', 42, 'edited'));
    expect(labelling).toBe('pr-size-42');
    expect(edited).toBe('pr-size-4002');
    expect(edited).not.toBe(labelling);
    expect(cEdited).toBe(true); // alone in its own group, so it cancels nothing
  });

  it('no two workflows can compute the same group (no static prefix is a prefix of another)', () => {
    const prefixes = files.flatMap((f) => {
      const g = block(readWorkflow(f))?.group;
      return typeof g === 'string' ? [[f, g.split('${{')[0]] as const] : [];
    });
    const clashes = prefixes.flatMap(([f, a]) =>
      prefixes.filter(([h, b]) => h !== f && b.startsWith(a)).map(([h]) => `${f} / ${h}`),
    );
    expect(clashes).toEqual([]);
  });

  it('the release gate inputs are unchanged: ci.yml, codeql.yml and sbom.yml still run on every push to main, with no branch or path change', () => {
    expect(triggers(readWorkflow('ci.yml'))).toEqual({
      pull_request: null,
      push: { branches: ['main'] },
      workflow_dispatch: null,
    });
    expect(triggers(readWorkflow('codeql.yml'))).toEqual({
      pull_request: { branches: ['main'] },
      push: { branches: ['main'] },
      schedule: [{ cron: '0 6 * * 1' }],
    });
    expect(triggers(readWorkflow('sbom.yml'))).toEqual({
      pull_request: { branches: ['main'] },
      push: { branches: ['main'], tags: ['v*.*.*'] },
      workflow_dispatch: null,
    });
    expect(triggers(readWorkflow('pr-size-labeler.yml'))).toEqual({
      pull_request: { types: ['opened', 'synchronize', 'reopened', 'edited'] },
    });
  });

  it('no workflow, required job or check is renamed, and no job but the two that collect has an if:', () => {
    const shape = (f: string) => {
      const wf = readWorkflow(f);
      return {
        name: wf.name,
        jobs: Object.entries(wf.jobs ?? {}).map(([id, j]) => [id, j.name ?? null, j.if ?? null]),
      };
    };
    expect(shape('ci.yml')).toEqual({
      name: 'CI',
      jobs: [
        ['build-and-test', null, ALWAYS],
        ['checks', 'Part - guards, lint, type check, build', null],
        ['tests', 'Part - tests ${{ matrix.part }}', null],
        ['rls-floor-guard', null, null],
        ['rls-live-tests', null, ALWAYS],
        ['rls-suites', 'Part - live database ${{ matrix.part }}', null],
        ['community-live-tests', null, null],
        ['mwb-3-live-tests', null, null],
      ],
    });
    expect(shape('codeql.yml')).toEqual({
      name: 'codeql',
      jobs: [['analyze', 'CodeQL JS/TS', null]],
    });
    expect(shape('pr-size-labeler.yml')).toEqual({
      name: 'pr-size-labeler',
      jobs: [['size-label', null, null]],
    });
  });

  it('negative controls: the rule sees a github.ref group, cancel: true, a removed block and each condition of the group and of the cancel undone alone', () => {
    // ci.yml with the given block placed above jobs:, whatever the file holds.
    const { jobs, ...head } = readWorkflow('ci.yml');
    const { group, cancel } = bothRules('ci-pr-');
    const ok = { group, 'cancel-in-progress': cancel };
    const breaks = (change: object, on: object = {}) =>
      ruleBreaks('ci.yml', { ...head, ...on, concurrency: { ...ok, ...change }, jobs }).join('\n');
    const grouped = (...parts: string[]) => breaks({ group: groupOf('ci-pr-', ...parts) });
    expect(breaks({})).toBe('');
    // (a) keyed on github.ref: a run by hand and a run started again would join the runs of main.
    expect(breaks({ group: 'ci-pr-${{ github.ref }}' })).toMatch(
      /reads github\.ref[\s\S]*two workflow_dispatch runs share the group ci-pr-refs\/heads\/main[\s\S]*started again joins/,
    );
    // (b) cancel-in-progress: true without a condition.
    expect(breaks({ 'cancel-in-progress': true })).toMatch(
      /cancel-in-progress is true[\s\S]*a workflow_dispatch run cancels another run/,
    );
    // (c) no run_id at the end: every run by hand lands in the group "ci-pr-false".
    expect(grouped(PR_NUMBER, PUSH_ON_MAIN)).toMatch(
      /does not fall back to github\.run_id[\s\S]*two workflow_dispatch runs share the group ci-pr-false/,
    );
    // (d) the rule before this one: every push on main has a group of its own, or cancels nothing.
    const left = /a newer push on main leaves the older run of main in the line/;
    expect(grouped(PR_NUMBER, 'github.run_id')).toMatch(left);
    expect(breaks({ 'cancel-in-progress': CANCEL_ON_PR })).toMatch(left);
    // (e) a run started again counts as a new push; (f) every event counts as a push.
    expect(grouped(PR_NUMBER, "github.event_name == 'push' && 'main'", 'github.run_id')).toMatch(
      /a push run started again joins the group ci-pr-main/,
    );
    expect(grouped(PR_NUMBER, "github.run_attempt == '1' && 'main'", 'github.run_id')).toMatch(
      /two workflow_dispatch runs share the group ci-pr-main/,
    );
    // (g) a push on another branch would take out the newest run of main.
    expect(breaks({}, { on: { pull_request: null, push: null } })).toMatch(
      /a push on something else than main joins the group of main/,
    );
    // (h) the block removed.
    const { concurrency: _removed, ...bare } = readWorkflow('codeql.yml');
    void _removed;
    expect(ruleBreaks('codeql.yml', bare)).toEqual(['codeql.yml: no top-level concurrency block']);
    // The evaluator: && and || return an operand, a missing property is null.
    const push = otherRun('7', 'push');
    expect(
      evaluate("github.event_name == 'pull_request' && github.event.pull_request.number", push),
    ).toBe(false);
    expect(
      evaluate("github.event_name == 'PULL_REQUEST' || github.run_id", prRun('8', 1, 'opened')),
    ).toBe(true);
    expect(evaluate("!(github.event.action != 'edited')", prRun('8', 1, 'edited'))).toBe(true);
    expect(evaluate('github.event.pull_request.number || github.run_id', push)).toBe('7');
  });
});

// ---- the five checks that are not required (CI-OPTIONAL-BE) ------------------

const OPTIONAL = 'optional-checks.yml';
const IN_CI = [
  'build-and-test',
  'Part - guards, lint, type check, build',
  'Part - tests 1',
  'Part - tests 2',
  'Part - tests 3',
  'rls-floor-guard',
  'rls-live-tests',
  'Part - live database 1',
  'Part - live database 2',
  'Part - live database 3',
  'Part - live database 4',
  'community-live-tests',
  'mwb-3-live-tests',
];
const PARTS = IN_CI.filter((c) => c.startsWith('Part - '));
const REQUIRED_IN_CI = IN_CI.filter((c) => !PARTS.includes(c));
const NOT_REQUIRED = [
  'Speed test, 45 clients (not required)',
  'All switches on (not required) (1/4)',
  'All switches on (not required) (2/4)',
  'All switches on (not required) (3/4)',
  'All switches on (not required) (4/4)',
];

/** The check names of one job: its name or id, once per value of a one-key matrix. */
function checkNames(id: string, job: Job): string[] {
  const base = job.name ?? id;
  const [dim] = Object.entries(job.strategy?.matrix ?? {});
  if (!dim) return [base];
  return (dim[1] as unknown[]).map((v) =>
    base.includes('${{') ? base.replace(`\${{ matrix.${dim[0]} }}`, String(v)) : `${base} (${v})`,
  );
}
const allChecks = (f: string) =>
  Object.entries(readWorkflow(f).jobs ?? {}).flatMap(([id, j]) => checkNames(id, j));

type Event = { event: string; action?: string; draft?: boolean; branch?: string };

/** The checks that take a machine for one event: the trigger first, then each job's if:. */
function starts(f: string, e: Event): string[] {
  if (!workflowFiles().includes(f)) return []; // a file that is not there starts nothing
  const wf = readWorkflow(f);
  const on = triggers(wf);
  if (!(e.event in on)) return [];
  const branches = (on[e.event] as { branches?: string[] } | null)?.branches;
  if (e.event === 'push' && branches && !branches.includes(e.branch ?? 'main')) return [];
  if (e.event === 'pull_request' && !prActions(wf).includes(e.action ?? '')) return [];
  const ctx =
    e.event === 'pull_request'
      ? prRun('5001', 42, e.action ?? '', e.draft)
      : otherRun('5001', e.event);
  return Object.entries(wf.jobs ?? {})
    .filter(
      ([, j]) =>
        j.if === undefined ||
        j.if === ALWAYS ||
        cancelValue(`\${{ ${String(j.if).replace(/^\$\{\{|\}\}$/g, '')} }}`, ctx),
    )
    .flatMap(([id, j]) => checkNames(id, j));
}

/** The names in scripts/setup-branch-protection.sh's REQUIRED_CHECKS=( ... ) block. */
function requiredOnMain(): string[] {
  const sh = readFileSync(join(ROOT, 'scripts', 'setup-branch-protection.sh'), 'utf8');
  const block = sh.split('\nREQUIRED_CHECKS=(\n')[1].split('\n)\n')[0];
  return [...block.matchAll(/^ {2}"([^"]+)"$/gm)].map((m) => m[1]);
}

describe('the five checks that are not required run once, when a pull request is ready (CI-OPTIONAL-BE)', () => {
  const pr = (action: string, draft: boolean): Event => ({ event: 'pull_request', action, draft });
  it.each<[string, Event, string[], string[]]>([
    ['a draft PR is opened', pr('opened', true), IN_CI, []],
    ['a draft PR gets a new push', pr('synchronize', true), IN_CI, []],
    ['a draft PR is reopened', pr('reopened', true), IN_CI, []],
    ['a PR is marked ready for review', pr('ready_for_review', false), [], NOT_REQUIRED],
    ['a ready PR gets a new push', pr('synchronize', false), IN_CI, []],
    ['a PR is opened ready', pr('opened', false), IN_CI, NOT_REQUIRED],
    ['a ready PR is reopened', pr('reopened', false), IN_CI, NOT_REQUIRED],
    ['a ready PR goes back to draft', pr('converted_to_draft', true), [], []],
    ['a push to main', { event: 'push' }, IN_CI, NOT_REQUIRED],
    ['a push to another branch', { event: 'push', branch: 'feature/x' }, [], []],
    ['a run by hand', { event: 'workflow_dispatch' }, IN_CI, NOT_REQUIRED],
  ])('%s: exactly these checks start', (_what, event, required, optional) => {
    expect({ ci: starts('ci.yml', event), optional: starts(OPTIONAL, event) }).toEqual({
      ci: required,
      optional,
    });
  });

  it('optional-checks.yml has these triggers and no others', () => {
    expect(triggers(readWorkflow(OPTIONAL))).toEqual({
      pull_request: { types: ['opened', 'reopened', 'ready_for_review'] },
      push: { branches: ['main'] },
      workflow_dispatch: null,
    });
  });

  it('the two jobs moved as they were: id, name, runner, limit, services, matrix and steps; the draft rule is the one thing new', () => {
    const wf = readWorkflow(OPTIONAL);
    const NOT_DRAFT = "github.event_name != 'pull_request' || !github.event.pull_request.draft";
    const setup = ['actions/checkout@v6', 'actions/setup-node@v6', 'Install dependencies'];
    const shape = Object.entries(wf.jobs ?? {}).map(
      ([id, { env: _env, services, steps, ...j }]) => {
        void _env;
        return {
          id,
          ...j,
          services: Object.values(services as Record<string, { image: string }>).map(
            (v) => v.image,
          ),
          steps: steps?.map((x) => x.name ?? x.uses),
          last: steps?.[steps.length - 1]?.run,
        };
      },
    );
    expect({ name: wf.name, shape }).toEqual({
      name: 'Optional checks',
      shape: [
        {
          id: 'speed-test',
          if: NOT_DRAFT,
          name: 'Speed test, 45 clients (not required)',
          'runs-on': 'ubuntu-latest',
          'continue-on-error': true,
          'timeout-minutes': 30,
          services: ['postgres:15'],
          steps: [
            ...setup,
            'Generate Prisma client',
            'Install postgresql-client',
            'Bootstrap Supabase-equivalent environment (CI only)',
            'Apply all migrations (prisma migrate deploy)',
            "Time the coach's six busiest screens (45 clients x 90 days)",
          ],
          last: 'npx jest test/speed/coach-busy-reads.speed.spec.ts --runInBand --testTimeout=120000',
        },
        {
          id: 'all-switches-on',
          if: NOT_DRAFT,
          name: 'All switches on (not required) (${{ matrix.shard }}/4)',
          'runs-on': 'ubuntu-latest',
          'continue-on-error': true,
          'timeout-minutes': 30,
          strategy: { 'fail-fast': false, matrix: { shard: [1, 2, 3, 4] } },
          services: ['redis:7-alpine'],
          steps: [
            ...setup,
            'Generate Prisma client',
            'Turn every FEATURE_* switch on',
            'Test (shard ${{ matrix.shard }}/4, all switches on)',
          ],
          last: 'npm test -- --shard=${{ matrix.shard }}/4',
        },
      ],
    });
  });

  it('every check ci.yml reports but its parts is required on main, and none that optional-checks.yml reports is', () => {
    const required = requiredOnMain();
    expect(required).toHaveLength(11);
    expect(allChecks('ci.yml').filter((c) => !required.includes(c))).toEqual(PARTS);
    expect(allChecks(OPTIONAL)).toEqual(NOT_REQUIRED);
    const taken = [...required, ...REQUIRED_IN_CI];
    const ids = Object.keys(readWorkflow(OPTIONAL).jobs ?? {});
    expect([...ids, ...allChecks(OPTIONAL)].filter((c) => taken.includes(c))).toEqual([]);
  });

  it('optional-checks.yml can only read the code, uses no secret, and runs only actions ci.yml runs', () => {
    const wf = readWorkflow(OPTIONAL);
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const j of Object.values(wf.jobs ?? {})) expect(j.permissions).toBeUndefined();
    expect(readFileSync(join(DIR, OPTIONAL), 'utf8')).not.toMatch(/\bsecrets\s*[.[]/);
    const uses = (f: string) =>
      Object.values(readWorkflow(f).jobs ?? {}).flatMap((j) =>
        (j.steps ?? []).flatMap((x) => x.uses ?? []),
      );
    expect(uses(OPTIONAL).length).toBeGreaterThan(0);
    expect(uses(OPTIONAL).filter((u) => !uses('ci.yml').includes(u))).toEqual([]);
  });
});

describe('the release gate does not see optional-checks.yml (CI-OPTIONAL-BE)', () => {
  const GH_REPO = 'acme/backend';
  const SHA = 'c23b9d9f3fcc106b92c061ceb7d04d7ec53038d7';
  const WF = '.github/workflows/';
  /** The gate's own list: path, jobs. Read from the script, so a changed list is seen here. */
  const gateList = () => {
    const sh = readFileSync(join(ROOT, 'scripts', 'ci', 'release-evidence-gate.sh'), 'utf8');
    const list = /^REQUIRED_WORKFLOWS="\$\{REQUIRED_WORKFLOWS:-(.*)\}"$/m.exec(sh)?.[1] ?? '';
    return list.split(';').map((e) => [e.split('=')[0], e.slice(e.indexOf('=') + 1).split('|')]);
  };

  /** Runs the real gate over the main runs of one commit; returns the workflows it called OK and its output. */
  function gate(extra: { path: string; status: string; conclusion: string | null }[]) {
    const dir = mkdtempSync(join(tmpdir(), 'optional-gate-'));
    try {
      const serve = (path: string, body: unknown) =>
        writeFileSync(
          join(
            dir,
            path.replace(/[/?&=]/g, (c) => ({ '/': '__', '?': '_Q_', '&': '_A_' })[c] ?? '_E_'),
          ),
          JSON.stringify(body),
        );
      const run = (
        id: number,
        path: string,
        status = 'completed',
        conclusion: unknown = 'success',
      ) => ({
        ...{ id, run_number: id, path, status, conclusion, head_sha: SHA, head_branch: 'main' },
        ...{ event: 'push', html_url: 'https://example.com/run' },
        ...{ repository: { full_name: GH_REPO }, head_repository: { full_name: GH_REPO } },
      });
      const green = gateList().map(([path], i) => run(i + 1, path as string));
      const added = extra.map((e, i) => run(90 + i, e.path, e.status, e.conclusion));
      serve(`repos/${GH_REPO}/actions/runs?head_sha=${SHA}&per_page=100`, {
        workflow_runs: [...added, ...green],
      });
      gateList().forEach(([, names], i) =>
        serve(`repos/${GH_REPO}/actions/runs/${i + 1}/jobs?per_page=100`, {
          jobs: (names as string[]).map((name) => ({
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        }),
      );
      const fake = join(ROOT, 'test', 'ci', 'fixtures', 'fake-gh.sh');
      writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\nexec bash "${fake}" "$@"\n`);
      chmodSync(join(dir, 'gh'), 0o755);
      const r = spawnSync('bash', [join(ROOT, 'scripts', 'ci', 'release-evidence-gate.sh')], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          FAKE_GH_DIR: dir,
          GH_REPO,
          RELEASE_SHA: SHA,
          DISPATCH_SHA: SHA,
          OUT_DIR: join(dir, 'out'),
        },
      });
      const out = `${r.stdout}\n${r.stderr}`;
      return { ok: [...out.matchAll(/gate: OK (\.github\S+) run/g)].map((m) => m[1]), out };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('its list names only checks ci.yml still reports, and never optional-checks.yml', () => {
    const list = Object.fromEntries(gateList()) as Record<string, string[]>;
    expect(Object.keys(list)).toEqual(
      ['ci.yml', 'codeql.yml', 'sbom.yml', 'dependency-audit.yml'].map((f) => WF + f),
    );
    expect(list[`${WF}ci.yml`].filter((c) => !allChecks('ci.yml').includes(c))).toEqual([]);
  });

  it('a red, running, cancelled or missing optional run on main stops nothing', () => {
    const passed = gateList().map(([path]) => path);
    const optional = (status: string, conclusion: string | null) => [
      { path: WF + OPTIONAL, status, conclusion },
    ];
    for (const extra of [
      [],
      optional('completed', 'success'),
      optional('completed', 'failure'),
      optional('completed', 'cancelled'),
      optional('in_progress', null),
      optional('queued', null),
    ]) {
      // Every run check passed; the next thing it reads is the CodeQL analysis, not served here.
      const { ok, out } = gate(extra);
      expect([extra, ok]).toEqual([extra, passed]);
      expect(out).toMatch(/API read failed for repos\/acme\/backend\/code-scanning\/analyses/);
    }
  });

  it('a newer green optional run never hides a red or running ci.yml run', () => {
    const green = { path: WF + OPTIONAL, status: 'completed', conclusion: 'success' };
    const red = gate([{ path: `${WF}ci.yml`, status: 'completed', conclusion: 'failure' }, green]);
    expect(red.ok).toEqual([]);
    expect(red.out).toMatch(/newest \.github\/workflows\/ci\.yml run #90 .* concluded 'failure'/);
    const going = gate([{ path: `${WF}ci.yml`, status: 'in_progress', conclusion: null }, green]);
    expect(going.ok).toEqual([]);
    expect(going.out).toMatch(/run #90 .* is 'in_progress', not completed/);
  });
});
