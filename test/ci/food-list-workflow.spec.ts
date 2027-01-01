// LIST-LOAD-BE: the workflow the owner starts by hand to look at the big food list, load it or take it out, and the proof
// that nothing else runs it. No GitHub, Fly or database here: a stand-in answers for flyctl.

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'zlib';
import { fitOf, main, WAITS } from '../../scripts/brand-foods/button';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const FILE = '.github/workflows/food-list.yml';
const BUTTON = '/app/dist/food-seed/scripts/brand-foods/button.js';
const COPY = '/tmp/food-list-7-1.jsonl.gz';
const SUM = 'a'.repeat(64);
const SECRET = 'postgresql://app:hunter2@db.example.test/postgres';

type Step = {
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = { if?: string; environment?: string; permissions?: unknown; steps: Step[] };
type Workflow = {
  'run-name'?: string;
  on: { workflow_dispatch: { inputs: Record<string, Record<string, unknown>> } };
  jobs: Record<string, Job>;
};
const workflow = parseYaml(read(FILE)) as Workflow;
const { list, 'food-list': bound } = workflow.jobs;
const all = [...list.steps, ...bound.steps];

/** Runs one step; `fly` is the body of a stand-in flyctl and gh, and what they are asked is kept. */
function runStep(
  name: string,
  env: Record<string, string>,
  fly = '',
  files: Record<string, string | Buffer> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'food-list-'));
  try {
    for (const f of ['calls', 'summary', 'output', 'env']) writeFileSync(join(dir, f), '');
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    for (const tool of ['flyctl', 'gh', 'curl']) {
      writeFileSync(
        join(dir, tool),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\necho '${SECRET}' >&2\n${fly}\n`,
      );
      chmodSync(join(dir, tool), 0o755);
    }
    const r = spawnSync('bash', ['-c', all.find((s) => s.name === name)?.run ?? 'exit 99'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_ENV: join(dir, 'env'),
        GITHUB_RUN_ID: '7',
        APP: 'app',
        BUTTON,
        COPY,
        EVERY: '1',
        ...env,
      },
    });
    const kept = (f: string) => readFileSync(join(dir, f), 'utf8');
    return {
      status: r.status,
      log: `${r.stdout}${r.stderr}`,
      calls: kept('calls').trim().split('\n'),
      summary: kept('summary'),
      output: kept('output'),
      env: kept('env'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('food-list.yml: the owner starts it by hand and approves it', () => {
  it('starts by hand only, looks unless told otherwise, and says in its title what is approved', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs).toEqual({
      do: expect.objectContaining({ default: 'look', options: ['look', 'load', 'take-back'] }),
      list: expect.objectContaining({ default: '', type: 'string' }),
    });
    expect(workflow['run-name']).toBe('Food list: ${{ inputs.do }} ${{ inputs.list }}');
  });

  it('the live server is reached from main only, after the approval, with the Fly token alone', () => {
    expect(list.if).toBe("github.ref == 'refs/heads/main'");
    expect(list.environment).toBeUndefined();
    expect(bound.environment).toBe('production-secrets');
    expect([...new Set(read(FILE).match(/secrets\.[A-Z_]+/g))]).toEqual(['secrets.FLY_API_TOKEN']);
    expect(JSON.stringify(list)).not.toMatch(/secrets\.|flyctl/);
    for (const s of all) {
      expect(s.run ?? '').not.toMatch(/\$\{\{|DATABASE_URL|DIRECT_URL|printenv/);
      if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it.each([
    ['look', '', 0],
    ['look', `12:${SUM}`, 0],
    ['load', `12:${SUM}`, 0],
    ['take-back', '', 0],
    ['load', '', 1],
    ['take-back', `12:${SUM}`, 1],
    ['load', `12:${SUM.slice(1)}`, 1],
    ['load', `12:${SUM}; ls`, 1],
    ['', '', 1],
    ['load; ls', '', 1],
  ])('checks what was asked: "%s" "%s"', (DO, LIST, status) => {
    const r = runStep('Validate inputs', { DO, LIST });
    expect(r.status).toBe(status);
    expect(r.output).toBe(status === 0 && LIST ? `run=12\nsum=${SUM}\n` : '');
    if (status) expect(r.summary).toMatch(/ Nothing ran\.\n$/);
  });
});

describe('food-list.yml: a load takes the list of a look on main', () => {
  const ASK = 'Take the list of a look on main only';
  const FETCH = 'Fetch the list that was named';
  const SAY = 'Say how many foods it holds, before the approval';
  const HEAD = 'c'.repeat(40);
  const look = {
    path: FILE,
    head_branch: 'main',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
  };
  /** A gh that answers with this run, and with how its commit stands to main. */
  const ask = (run: object | string, commit = '{"status":"behind"}') =>
    runStep(
      ASK,
      { GH_TOKEN: 't', GH_REPO: 'o/r', RUN: '12' },
      `case "$*" in
        'api repos/o/r/actions/runs/12') cat run.json ;;
        'api repos/o/r/compare/refs/heads/main...${HEAD}') echo '${commit}' ;;
        *) exit 1 ;;
      esac`,
      { 'run.json': typeof run === 'string' ? run : JSON.stringify(run) },
    );

  it.each(['behind', 'identical'])(
    'goes on with a look on main that ended green (%s)',
    (status) => {
      const r = ask(look, JSON.stringify({ status }));
      expect([r.status, r.log, r.summary]).toEqual([0, 'The list is from a look on main.\n', '']);
      expect(r.calls).toEqual([
        'api repos/o/r/actions/runs/12',
        `api repos/o/r/compare/refs/heads/main...${HEAD}`,
      ]);
    },
  );

  const NOT_A_LOOK =
    'A load takes the list of a look on main that ended green, and this number is not from one. Start with a look. Nothing ran.';
  const NO_ANSWER =
    'GitHub does not know the run of this number, or did not answer. Copy the long number again and start again. Nothing ran.';
  it.each<[string, object | string, string?, string?]>([
    ['another workflow', { ...look, path: '.github/workflows/ci.yml' }],
    ['another branch', { ...look, head_branch: 'alm/list-load-be' }],
    ['another event', { ...look, event: 'push' }],
    ['a run that failed', { ...look, conclusion: 'failure' }],
    ['a run that was canceled', { ...look, conclusion: 'cancelled' }],
    ['a run that is not over', { ...look, status: 'in_progress' }],
    ['a commit beside main', look, '{"status":"diverged"}'],
    ['a commit ahead of main', look, '{"status":"ahead"}'],
    ['an answer without a run', {}],
    ['an answer that is not JSON', 'x'],
    ['no answer', '', undefined, NO_ANSWER],
  ])('stops before the approval for %s', (...[, run, commit, why = NOT_A_LOOK]) => {
    const r = ask(run, commit);
    expect([r.status, r.log]).toEqual([1, `::error::${why}\n`]);
    expect(r.summary).toBe(`${why}\n`);
  });

  it('is asked in the job before the approval, for every number typed in, and before the list is fetched', () => {
    const names = list.steps.map((s) => s.name);
    expect(names.slice(0, 4)).toEqual(['Validate inputs', ASK, FETCH, SAY]);
    for (const name of [ASK, FETCH, SAY])
      expect(list.steps.find((s) => s.name === name)?.if).toBe("inputs.list != ''");
    expect(list.steps[1].env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      GH_REPO: '${{ github.repository }}',
      RUN: '${{ steps.asked.outputs.run }}',
    });
    expect(list.steps[2].with).toEqual({
      name: 'food-list',
      'run-id': '${{ steps.asked.outputs.run }}',
      'github-token': '${{ github.token }}',
    });
    expect(list.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(bound.if).toContain("needs.list.result == 'success'");
  });

  it('says how many foods the named list holds, in the words of the look', () => {
    const file = gzipSync(
      '{"about":"x"}\n{"source_key":"off:1"}\n{"source_key":"off:2"}\n{"source_key":"usda-branded:1"}\n',
    );
    const sum = createHash('sha256').update(file).digest('hex');
    const files = { 'brand-foods.jsonl.gz': file };
    const r = runStep(SAY, { SUM: sum }, '', files);
    const words = `1 foods of USDA and 2 of Open Food Facts, ${file.length} bytes.`;
    expect([r.status, r.summary]).toEqual([0, `### The list of your look\n\n${words}\n`]);
    const report = { rows: { 'usda-branded': 1, off: 2 }, gzip_bytes: file.length };
    const looked = runStep('Name the list', {}, '', {
      ...files,
      'report.json': JSON.stringify(report),
    });
    expect(looked.summary).toBe(`### The list is built\n\n${words}\n`);

    const other = runStep(SAY, { SUM }, '', files);
    expect(other.status).toBe(1);
    expect(other.summary).toBe(
      'The list is not the one that the long number names. Copy the long number again and start again. Nothing ran.\n',
    );
  });
});

describe('food-list.yml: the list is built from the two public files, and kept only when its page says so', () => {
  const report = {
    next: 'Next: step 3. The steps are at the top.',
    rows_found: { 'usda-branded': 414509, off: 496837 },
    rows_expected: { 'usda-branded': 414509, off: 488556 },
    rows: { 'usda-branded': 414509, off: 463645 },
    foods_with_a: {
      'USDA pack name': 396310,
      'USDA maker': 409656,
      'Open Food Facts brand': 351466,
    },
    servings: { 'usda-branded': { kept: 409243 }, off: { kept: 221951 } },
    read_as_no_brand: [['N/A', 348, 'USDA pack name']],
  };
  const foods = (alone: number, signature: number) =>
    gzipSync(
      [
        '{"about":"x"}',
        ...Array(alone).fill('{"source_key":"usda-branded:1","brand":"KIRKLAND, Costco"}'),
        ...Array(signature).fill('{"source_key":"usda-branded:2","brand":"KIRKLAND SIGNATURE"}'),
      ].join('\n'),
    );
  const check = (over: object, file = foods(13, 97)) =>
    runStep('Check the list as its page says', {}, '', {
      'report.json': JSON.stringify({ ...report, ...over }),
      'brand-foods.jsonl.gz': file,
    });

  it('downloads the files the page of the builder names', () => {
    const named = (text: string) => [...new Set(text.match(/https:\/\/\S+?\.(?:zip|csv\.gz)/g))];
    const page = read('scripts/brand-foods/build.py').split('Run:')[0];
    expect(named(all.find((s) => s.run?.includes('curl'))?.run ?? '')).toEqual(named(page));
  });

  it('keeps the list of 2026-12-30', () => {
    expect(check({})).toMatchObject({ status: 0, summary: '' });
  });

  it.each<[string, object, ReturnType<typeof foods>?]>([
    ['the builder says STOP', { next: 'STOP: off has 3 foods' }],
    ['USDA has another number', { rows_found: { 'usda-branded': 414508, off: 496837 } }],
    [
      'a place for the brand is empty',
      { foods_with_a: { ...report.foods_with_a, 'USDA pack name': 0 } },
    ],
    [
      'most foods of USDA have no maker',
      { foods_with_a: { ...report.foods_with_a, 'USDA maker': 9 } },
    ],
    [
      'most foods have no brand',
      { foods_with_a: { ...report.foods_with_a, 'Open Food Facts brand': 9 } },
    ],
    ['too few portions', { servings: { 'usda-branded': { kept: 409243 }, off: { kept: 45000 } } }],
    ['a brand is not text', { read_as_no_brand: [['NOT TEXT, such as 7', 1, 'USDA maker']] }],
    ['too many of KIRKLAND alone', {}, foods(20, 97)],
  ])('does not keep it when %s', (...[, over, file]) => {
    const r = check(over, file);
    expect(r.status).toBe(1);
    expect(r.summary).toMatch(/ The list is not kept\.\n$/);
  });

  it('names it by its run and its checksum', () => {
    const files = { 'brand-foods.jsonl.gz': 'x', 'report.json': JSON.stringify(report) };
    const r = runStep('Name the list', {}, '', files);
    expect(r.output).toMatch(/^run=7\nsum=[0-9a-f]{64}\n$/);
  });
});

describe('food-list.yml: inside the live server', () => {
  const FIND = 'Find a machine of the live server, and copy the list into it';
  const RUN = 'Run it inside the live server';
  const machines =
    '[{"id":"stopped00001","state":"stopped"},{"id":"started00001","state":"started"}]';
  /** A flyctl that lists `found`, and answers the checksum of the button and of the copy. */
  const fly = (found: string, button: string, copy = `${SUM}  ${COPY}`) => `case "$*" in
    'machines list'*) echo '${found}' ;;
    *'sha256sum ${BUTTON}') echo '${button}' ;;
    *'grep -c PACE ${BUTTON}') echo 3 ;;
    *'sha256sum ${COPY}') printf '%s\\r\\n' '${copy}' ;;
  esac`;
  const there = `${SUM}  ${BUTTON}`;

  it('copies the list into one started machine and checks the copy', () => {
    const r = runStep(FIND, { DO: 'load', SUM }, fly(machines, there));
    expect([r.status, r.log, r.env]).toEqual([
      0,
      'The live server is ready.\n',
      'MACHINE=started00001\n',
    ]);
    const at = '-a app --machine started00001';
    expect(r.calls).toEqual([
      'machines list -a app --json',
      `ssh console ${at} -C sha256sum ${BUTTON}`,
      `ssh console ${at} -C grep -c PACE ${BUTTON}`,
      `ssh sftp put ${at} brand-foods.jsonl.gz ${COPY}`,
      `ssh console ${at} -C sha256sum ${COPY}`,
    ]);
  });

  it('taking back copies nothing', () => {
    const r = runStep(FIND, { DO: 'take-back', SUM: '' }, fly(machines, there));
    expect([r.status, r.calls.length]).toEqual([0, 2]);
  });

  it.each([
    [
      'no machine answers',
      fly('', ''),
      'The live server did not answer. Wait five minutes and start again.',
    ],
    [
      'no machine is started',
      fly('[]', ''),
      'The live server did not answer. Wait five minutes and start again.',
    ],
    [
      'the machine is silent',
      fly(machines, ''),
      'The live server did not answer. Wait five minutes and start again.',
    ],
    [
      'the server is older than the button',
      fly(machines, `sha256sum: ${BUTTON}: No such file or directory`),
      'The live server does not have this button yet: release the server from main first.',
    ],
    [
      'the copy is cut',
      fly(machines, there, `${'b'.repeat(64)}  ${COPY}`),
      'The copy on the live server is not whole. Start again.',
    ],
    [
      'the copy fails',
      `[ "$2" != sftp ] || exit 1\n${fly(machines, there)}`,
      'The list could not be copied to the live server. Start again.',
    ],
  ])('stops when %s, and shows nothing of what the server said', (_when, body, why) => {
    const r = runStep(FIND, { DO: 'look', SUM }, body);
    expect([r.status, r.log]).toEqual([1, `::error::${why} Nothing was written.\n`]);
    expect(r.summary).toBe(`${why} Nothing was written.\n`);
  });

  // LIST-LOAD-GENTLE-BE, seat LS: here the stand-in runs on this computer what it is asked to run on the machine, and the
  // button that lies there is the one from before: the whole list in one piece, and no look at whether its file is gone.
  it('stops when the live server still has the button from before the small parts', () => {
    const r = runStep(
      FIND,
      {
        DO: 'load',
        SUM: createHash('sha256').update('list').digest('hex'),
        BUTTON: './button.js',
        COPY: './copy',
      },
      `case "$1 $2" in
        'machines list') echo '${machines}' ;;
        'ssh sftp') cp "\${@: -2:1}" "\${@: -1}" ;;
        'ssh console') \${@: -1} ;;
      esac`,
      {
        'button.js':
          '// load <file>: it writes the list, all of it or nothing. A second load changes nothing\n',
        'brand-foods.jsonl.gz': 'list',
      },
    );
    expect(r.log).not.toContain('The live server is ready.');
    expect(r.status).toBe(1);
  });

  const say = (lines: string[], code = 0) =>
    `printf '%s\\r\\n' ${lines.map((l) => `'${l}'`).join(' ')}\nexit ${code}`;
  const asked = { MACHINE: 'started00001', LIST: `7:${SUM}` };
  it.each([
    ['look', `look ${COPY}`, '[food list] looked, nothing written'],
    ['load', `load ${COPY}`, '[food list] loaded: 5 new, 0 changed, 0 the same'],
    ['take-back', 'take-back', '[food list] taken back: 5 foods are out, 0 are left'],
  ])('%s runs the button once, and shows its lines and no other', (DO, args, last) => {
    const r = runStep(
      RUN,
      { ...asked, DO },
      say(['Connecting', SECRET, '[food list] it fits', last]),
    );
    expect([r.status, r.log]).toEqual([0, `[food list] it fits\n${last}\n`]);
    expect(r.calls).toEqual([
      `ssh console -a app --machine started00001 -C node --max-old-space-size=256 ${BUTTON} ${args}`,
    ]);
    // The long number that a load needs stands under a look, and nowhere else.
    expect(r.summary.includes(`7:${SUM}`)).toBe(DO === 'look');
  });

  it.each<[string, string, string[], number]>([
    ['it fails', 'load', ['[food list] loaded: 5 new'], 1],
    ['it breaks off', 'load', ['[food list] 100,000 of 878,154 so far'], 0],
    ['it did another thing', 'load', ['[food list] looked, nothing written'], 0],
    ['it does not fit', 'look', ['[food list] stopped, nothing written: IT DOES NOT FIT'], 1],
    ['nothing is said', 'take-back', [''], 0],
  ])('is red when %s', (_when, DO, lines, code) => {
    const r = runStep(RUN, { ...asked, DO }, say(lines, code));
    expect(r.status).toBe(1);
    expect(r.log).toContain('::error::It did not finish');
    expect(r.summary).toContain(lines[0] || 'The live server said nothing.');
    expect(r.summary).not.toContain(SUM);
  });

  // LIST-LOAD-GENTLE-BE: a load is watched from outside; the stand-in for curl gives its answers from the file "answers".
  it.each([
    ['two silent answers in a row stop it', 'no no', 1],
    ['one silent answer does not', 'no yes no yes', 0],
  ])('a load goes on only while the live server answers: %s', (_when, answers, status) => {
    const r = runStep(
      RUN,
      { ...asked, DO: 'load' },
      `case "$*" in
        *https://app.fly.dev/readyz*) read -r now rest < answers; echo "$rest" > answers; [ "$now" != no ] || exit 22 ;;
        *) echo '[food list] 50,000 of 878,154 so far'; for i in 1 2 3 4 5 6 7 8 9; do sleep 0.5; done; echo '[food list] loaded: 5 new' ;;
      esac`,
      { answers: `${answers}\n` },
    );
    expect(r.status).toBe(status);
    expect(r.summary.includes('gave no answer twice')).toBe(status === 1);
    expect(r.summary).not.toContain('stopped');
    expect(r.summary.includes('[food list] loaded: 5 new')).toBe(status === 0);
  });

  const DELETE = { MACHINE: 'started00001', DO: 'load', TRIES: '4', EVERY: '0' };
  it('the copy is deleted, whatever happened before', () => {
    const step = bound.steps.find((s) => s.name === 'Delete the copy');
    expect(step?.if).toContain('always()');
    const r = runStep('Delete the copy', { ...DELETE, STATUS: 'success' });
    expect([r.calls, r.summary]).toEqual([
      [`ssh console -a app --machine started00001 -C rm -f ${COPY}`],
      '',
    ]);
  });

  it.each<[string, string, number, string]>([
    ['works at the third try', '[ "$(wc -l < calls)" -ge 3 ]', 3, 'ends by itself'],
    ['never works', 'exit 1', 4, 'THE LOAD MAY STILL BE RUNNING'],
  ])(
    'after a load that was cancelled the deletion is tried again, and %s: the page says what is so, and the lines of the load',
    (_when, fly, calls, words) => {
      const lines = '[food list] 50,000 of 878,154 so far\n';
      const files = { lines, begun: '' };
      const r = runStep('Delete the copy', { ...DELETE, STATUS: 'cancelled' }, fly, files);
      expect(r.calls).toHaveLength(calls);
      expect(r.summary).toContain(lines);
      expect(r.summary).toContain('This run was cancelled');
      expect(r.summary).toContain(words);
    },
  );

  it('a load leaves its mark before the live server is asked to run it', () => {
    const r = runStep(
      RUN,
      { ...asked, DO: 'load' },
      "[ ! -e begun ] || echo '[food list] loaded: 5 new'",
    );
    expect([r.status, r.log]).toEqual([0, '[food list] loaded: 5 new\n']);
  });

  it.each<[string, Record<string, string>]>([
    ['never began', {}],
    [
      'said itself that it stopped',
      { begun: '', told: '', lines: '[food list] stopped, nothing written: IT DOES NOT FIT\n' },
    ],
  ])('a load that %s is not called one that may still run', (_when, files) => {
    const r = runStep('Delete the copy', { ...DELETE, STATUS: 'failure' }, 'exit 1', files);
    expect([r.status, r.calls.length, r.summary]).toEqual([0, 4, '']);
  });
});

describe('the button itself', () => {
  it('says in one line whether the list fits: up to nine tenths of what the plan holds', () => {
    expect(fitOf(190e6, 330e6)).toEqual({
      fits: true,
      line: 'it fits the 8 GB of the Pro plan: the database has 190 MB now and 520 MB with the list, for a short time up to 1,510 MB; the plan holds 8,000 MB',
    });
    expect(fitOf(7200e6 - 4 * 330e6, 330e6).fits).toBe(true);
    const over = fitOf(7201e6 - 4 * 330e6, 330e6);
    expect([over.fits, over.line.slice(0, 16)]).toEqual([false, 'IT DOES NOT FIT:']);
  });

  it('lets the database end a load that fell asleep before the next one gives up waiting', () => {
    expect(WAITS).toEqual({ asleep: 60_000, lock: 90_000 });
  });

  it.each([
    [[]],
    [['look']],
    [['load']],
    [['take-back', 'x']],
    [['look', 'a', 'b']],
    [['--confirm']],
  ])('makes no connection for anything else: %j', async (args: string[]) => {
    const said: string[] = [];
    const connect = () => {
      throw new Error('connected');
    };
    expect(
      await main(args, { log: (l) => void said.push(l), connect, env: { DIRECT_URL: SECRET } }),
    ).toBe(2);
    expect(said).toEqual(['[food list] usage: look <file>, load <file> or take-back']);
  });

  it('never prints the address of the database, nor what the database said', async () => {
    const said: string[] = [];
    const connect = () => {
      throw Object.assign(new Error(SECRET), { code: 'P1001' });
    };
    expect(
      await main(['take-back'], {
        log: (l) => void said.push(l),
        connect,
        env: { DIRECT_URL: SECRET },
      }),
    ).toBe(1);
    expect(said.join()).toContain('stopped, nothing written');
    expect(said.join()).not.toContain('hunter2');
  });

  it('a merge, Fly Deploy, a migration and the server never run it, and the image has it', () => {
    const walk = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
      );
    const files = ['.github/workflows', 'src', 'scripts', 'prisma/migrations'].flatMap(walk);
    const naming = [...files, 'package.json', 'fly.toml', 'lefthook.yml'].filter((f) =>
      /brand-foods\/button|\.\/button'/.test(read(f)),
    );
    // Beside the workflow, one comment that names it.
    expect(naming.sort()).toEqual([FILE, 'scripts/load-brand-foods.ts']);
    expect(read('Dockerfile')).toContain(`test -f ${BUTTON.replace('/app/', '')}`);
    expect(read('Dockerfile')).not.toMatch(/node [^\n]*button/);
    expect(read('tsconfig.food-seed.json')).toContain('"scripts/brand-foods/button.ts"');
  });

  it('the pages name it: the guide with every step, and the list of what reaches production', () => {
    const guide = read('docs/food-list.md').replace(/\s+/g, ' ');
    for (const word of [
      'Food List (operator)',
      'Run workflow',
      'Review deployments',
      'take-back',
      'Approve it only if you started this load yourself and the number of foods is the one from your look',
      'another run holds the list',
    ])
      expect(guide).toContain(word);
    expect(read(FILE)).toMatch(/^name: Food List \(operator\)$/m);
    expect(read('docs/delivery-controls.md').replace(/\s+/g, ' ')).toMatch(
      /Food List \(`food-list\.yml`\)[^#]*reads `FLY_API_TOKEN` alone/,
    );
  });
});
