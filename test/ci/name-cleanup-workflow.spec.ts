// NAME-CLEANUP-BE: the operator workflow that runs scripts/clear-address-names.ts, and the proof that
// nothing else does: not a merge, not Fly Deploy, not the server. No GitHub, Fly or database here.

import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import * as ts from 'typescript';
import { runCli } from '../../scripts/clear-address-names';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const FILE = '.github/workflows/name-cleanup.yml';
const COMPILED = 'dist/name-cleanup/scripts/clear-address-names.js';
const READERS = 'dist/common/person-name.js';
const USES_RULE = ['dist/coach/coach.service.js', 'dist/community/member-display-name.js'];
const LINE =
  '[clear-address-names] {"mode":"clear","applied":false,"members":9,"would_change":4,' +
  '"other_address":1,"first_part_only":1,"no_name_now":1,"left_out":2,"changed":0,"changed_meanwhile":0,"stopped":null}';
const COACHES = '[clear-address-names] {"coaches_own_address":2}';
const BEFORE = '2026-12-28T00:00:00Z';

type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = { if?: string; environment?: string; steps: Step[] };
type Workflow = {
  'run-name'?: string;
  on: { workflow_dispatch: { inputs: Record<string, Record<string, unknown>> } };
  jobs: Record<string, Job>;
};
const workflow = () => parseYaml(read(FILE)) as Workflow;
const job = () => workflow().jobs['name-cleanup'];
const runOf = (name: string): string => job().steps.find((s) => s.name === name)?.run ?? 'exit 99';

/** Runs one step with a stand-in flyctl that prints `out` and keeps the command it was given. */
function runStep(name: string, env: Record<string, string>, out = LINE, code = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'name-cleanup-'));
  try {
    writeFileSync(join(dir, 'out'), `${out}\n`);
    writeFileSync(
      join(dir, 'flyctl'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\ncat "${dir}/out"\necho 'jo@example.test' >&2\nexit ${code}\n`,
    );
    writeFileSync(join(dir, 'calls'), '');
    writeFileSync(join(dir, 'summary'), '');
    chmodSync(join(dir, 'flyctl'), 0o755);
    const r = spawnSync('bash', ['-c', runOf(name)], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        APP: 'app',
        MAX: '',
        BEFORE: '',
        ...env,
      },
    });
    return {
      status: r.status,
      log: `${r.stdout}${r.stderr}`,
      calls: readFileSync(join(dir, 'calls'), 'utf8'),
      summary: readFileSync(join(dir, 'summary'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('name-cleanup.yml: an operator starts it and the owner approves it', () => {
  it('runs on workflow_dispatch only, and counts unless told otherwise', () => {
    const wf = workflow();
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect(wf.on.workflow_dispatch.inputs.mode).toMatchObject({
      default: 'dry-run',
      type: 'choice',
      options: ['dry-run', 'apply', 'undo-dry-run', 'undo'],
    });
  });

  it('the title the owner sees at the approve button holds the mode, the count and the time', () => {
    const title = workflow()['run-name'] ?? '';
    for (const input of ['mode', 'max', 'created_before']) {
      expect(title).toMatch(new RegExp(`\\$\\{\\{ inputs\\.${input}( \\|\\| 'none')? \\}\\}`));
    }
  });

  it('runs from main only, behind the guard, in production-secrets, with the Fly token alone', () => {
    expect(job().if).toBe(
      "github.ref == 'refs/heads/main' && needs.secrets-environment-guard.result == 'success'",
    );
    expect(job().environment).toBe('production-secrets');
    expect([...new Set(read(FILE).match(/secrets\.[A-Z_]+/g))]).toEqual(['secrets.FLY_API_TOKEN']);
    for (const s of job().steps) {
      expect(s.run ?? '').not.toMatch(/\$\{\{|DATABASE_URL|DIRECT_URL|printenv/);
      if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it.each([
    ['dry-run', '', '', 0],
    ['apply', '4', '', 0],
    ['undo-dry-run', '', BEFORE, 0],
    ['undo', '4', BEFORE, 0],
    ['wipe', '', '', 1],
    ['apply', '', '', 1],
    ['apply', '4 --undo', '', 1],
    ['undo-dry-run', '', '', 1],
    ['undo', '', BEFORE, 1],
    ['undo', '4', `${BEFORE}; ls`, 1],
  ])('checks its inputs: mode %s, max "%s", before "%s"', (MODE, MAX, before, status) => {
    expect(runStep('Validate inputs', { MODE, MAX, BEFORE: before }).status).toBe(status);
  });

  it.each([
    ['dry-run', ''],
    ['apply', ' --apply --max=4'],
    ['undo-dry-run', ` --undo --created-before=${BEFORE}`],
    ['undo', ` --undo --created-before=${BEFORE} --apply --max=4`],
  ])('mode %s passes the script exactly its own flags', (MODE, flags) => {
    const r = runStep('Run the name cleanup inside the machine', { MODE, MAX: '4', BEFORE });
    expect(r.status).toBe(0);
    expect(r.calls.trim()).toBe(`ssh console -a app -C node /app/${COMPILED}${flags}`);
    expect(r.log).toContain('"would_change":4');
  });

  it('the public run log and summary only ever hold the two lines of counts', () => {
    const noisy = `jo@example.test\n${LINE}\n${COACHES}\n[clear-address-names] jo@example.test`;
    for (const code of [0, 1]) {
      const step = 'Run the name cleanup inside the machine';
      const r = runStep(step, { MODE: 'dry-run' }, noisy, code);
      expect(r.status).toBe(code);
      expect(r.log).toContain(`${LINE}\n${COACHES}\n`);
      expect(r.summary).toBe(`### Name cleanup (dry-run)\n\n    ${LINE}\n    ${COACHES}\n`);
      expect(`${r.log}${r.summary}`).not.toContain('jo@');
    }
  });

  it('every line the script prints gets through whole', async () => {
    const jo = { id: 'id-01', name: 'jo@example.test', email: 'jo@example.test', role: 'student' };
    const row = { ...jo, created_at: new Date(0), deleted_at: null, contract_templates: [] };
    const failure = Object.assign(new Error(row.name), { code: 'P2034' });
    const printed: string[] = [];
    const run = async (argv: string[], read: () => unknown[], write: () => unknown[]) => {
      const prisma: any = {
        user: { findMany: async () => read(), updateMany: () => null },
        $transaction: async () => write(),
        $disconnect: async () => undefined,
      };
      await runCli(
        argv,
        () => prisma,
        (l) => printed.push(l),
      );
    };
    const fail = () => {
      throw failure;
    };
    const past = '--created-before=2026-01-01T00:00:00Z';
    const real = ['--apply', '--max=4'];
    for (const argv of [
      [],
      real,
      ['--apply', '--max=0'],
      ['--undo', past],
      ['--undo', past, ...real],
    ])
      await run(
        argv,
        () => [row],
        () => [{ count: 1 }],
      );
    await run(real, () => [row], fail);
    await run([], fail, fail);
    expect(printed).toHaveLength(13);
    const refused = [
      '--aply',
      '--apply',
      '--undo',
      '--created-before=soon',
      '--created-before=2026-02-31T00:00Z',
    ];
    for (const flag of refused) await run(['--undo', flag], fail, fail);
    await run(['--apply', '--max=x'], fail, fail);
    expect(printed).toHaveLength(19);
    expect(new Set(printed.slice(13)).size).toBe(6);
    const step = 'Run the name cleanup inside the machine';
    const r = runStep(step, { MODE: 'dry-run' }, printed.join('\n'));
    expect(r.log).toBe(`${printed.join('\n')}\n`);
  });

  it.each([
    'Jane Smith lives here',
    '{"name":"Jane Smith"}',
    '{"coaches_own_address":2,"name":"Jane"}',
    '{"coaches_own_address":2} Jane Smith',
    `${LINE.slice(22).replace('null', '"Jane Smith"')}`,
    `${LINE.slice(22).replace('"applied"', '"name":"Jane","applied"')}`,
    'refused, nothing ran: Jane Smith',
    'stopped before any change, changed=0 Jane Smith',
  ])('a tagged line the script never prints is dropped: %s', (text) => {
    const step = 'Run the name cleanup inside the machine';
    const r = runStep(step, { MODE: 'dry-run' }, `${LINE}\n[clear-address-names] ${text}`);
    expect(r.log).toBe(`${LINE}\n`);
    expect(r.summary).not.toContain('Jane');
  });

  it('a run that brings back no counts fails', () => {
    const r = runStep('Run the name cleanup inside the machine', { MODE: 'dry-run' }, 'hello');
    expect(r.status).toBe(1);
    expect(r.log).toContain('No line of counts came back.');
  });

  it('a real run needs the readers of PR 1325 in the running image; a count does not', () => {
    const step = 'Check the running image';
    const hashes = (...files: string[]) =>
      files.map((f) => `${'a'.repeat(64)}  /app/${f}`).join('\n');
    expect(runStep(step, { MODE: 'dry-run' }, hashes(COMPILED)).status).toBe(0);
    const without = runStep(step, { MODE: 'apply' }, hashes(COMPILED), 1);
    expect(without.status).toBe(1);
    expect(without.log).toContain(`has no /app/${READERS}`);
    const readers = USES_RULE.map((f) => `/app/${f}`).join('\n');
    const image = `${hashes(COMPILED, READERS)}\n${readers}`;
    expect(runStep(step, { MODE: 'apply' }, image).status).toBe(0);
    expect(runStep(step, { MODE: 'dry-run' }, 'no machine', 1).status).toBe(1);
  });
});

describe('the script is in the image, and only the workflow runs it', () => {
  it('the workflow and the image name the file the compile makes', () => {
    const cfg = join(ROOT, 'tsconfig.name-cleanup.json');
    const { config, error } = ts.readConfigFile(cfg, (p) => ts.sys.readFile(p));
    expect(error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, cfg);
    const js = ts
      .getOutputFileNames(parsed, join(ROOT, 'scripts/clear-address-names.ts'), false)
      .find((f) => f.endsWith('.js'));
    expect(relative(ROOT, js ?? '')).toBe(COMPILED);
    const df = read('Dockerfile');
    const [build, runtime] = [
      df.slice(0, df.indexOf('AS runtime')),
      df.slice(df.indexOf('AS runtime')),
    ];
    expect(build.indexOf('npx tsc -p tsconfig.name-cleanup.json')).toBeGreaterThan(
      build.indexOf('RUN npm run build'),
    );
    expect(runtime).toContain(`test -f ${COMPILED}`);
    expect(read(FILE)).toContain(`/app/${COMPILED}`);
  });

  it('the page on production secrets names it beside the token and in the setup steps', () => {
    const page = read('docs/delivery-controls.md');
    expect(page).toMatch(/^\| `FLY_API_TOKEN` .*name-cleanup.*\|$/m);
    expect(page).toMatch(/because Fly Deploy, the eight\s+workflows of \S2\.2, Name Cleanup and/);
  });

  it('a merge, Fly Deploy, a migration and the server never name it', () => {
    const word = /clear-address-names|name-cleanup/;
    const walk = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
      );
    const files = ['.github/workflows', 'src', 'scripts', 'prisma/migrations'].flatMap(walk);
    const naming = [...files, 'package.json', 'fly.toml', 'lefthook.yml'].filter((f) =>
      word.test(read(f)),
    );
    expect(naming.sort()).toEqual([FILE, 'scripts/clear-address-names.ts']);
    expect(read('Dockerfile')).toMatch(/^CMD \["node", "dist\/main\.js"\]$/m);
    expect(read('Dockerfile')).not.toMatch(/node dist\/name-cleanup/);
  });
});
