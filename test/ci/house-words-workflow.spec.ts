// PROGRAM-WORDS-LIVE: the button that swaps the words of the ready programs in the live database. The steps run here
// beside a stand-in flyctl; no GitHub, Fly or database. That production needs the exact approval:
// test/swap-program-words.spec.ts. That the file waits for the owner: test/ci/production-secrets-workflows.spec.ts.
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';
import * as ts from 'typescript';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const FILE = '.github/workflows/house-words.yml';
const SCRIPT = 'dist/house-seed/scripts/swap-program-words.js';
const FILES = ['seed/clinic-programs.v1.json', 'seed/clinic-programs.words.json'];
const CHECK = 'Check that the live server has these words';
const RUN = 'Run the swap inside the live server';
const COUNTS = 'sets 1, programs 2, notes 300, versions 40, days 20, days kept 1';
const SECRET = 'postgresql://app:hunter2@db.example.test/postgres';

type Step = { name?: string; run?: string; uses?: string };
type Workflow = {
  on: { workflow_dispatch: { inputs: Record<string, Record<string, unknown>> } };
  concurrency: unknown;
  jobs: Record<string, { if?: string; environment?: string; steps: Step[] }>;
};
const workflow = (file: string) => parseYaml(read(file)) as Workflow;
const wf = workflow(FILE);
const job = wf.jobs['house-words'];
const sum = (text: string) => createHash('sha256').update(text).digest('hex');

/** Runs one step in the repository, with a stand-in flyctl that prints `out` and keeps its command. */
function runStep(name: string, MODE: string, out = '', code = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'house-words-'));
  try {
    writeFileSync(join(dir, 'out'), `${out}\n`);
    for (const f of ['calls', 'summary']) writeFileSync(join(dir, f), '');
    writeFileSync(
      join(dir, 'flyctl'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\ncat "${dir}/out"\necho "${SECRET}" >&2\nexit ${code}\n`,
    );
    chmodSync(join(dir, 'flyctl'), 0o755);
    const script = job.steps.find((s) => s.name === name)?.run ?? 'exit 99';
    const GITHUB_STEP_SUMMARY = join(dir, 'summary');
    const env = { PATH: `${dir}:${process.env.PATH ?? ''}`, GITHUB_STEP_SUMMARY, APP: 'app', MODE };
    const r = spawnSync('bash', ['-c', script], { cwd: ROOT, encoding: 'utf8', env });
    const text = (f: string) => readFileSync(join(dir, f), 'utf8');
    return {
      status: r.status,
      log: `${r.stdout}${r.stderr}`,
      calls: text('calls').trim(),
      summary: text('summary'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('house-words.yml: the owner starts it by hand and approves it', () => {
  it('starts by hand only, counts unless told otherwise, and never beside the House Seed', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    const options = ['dry-run', 'apply', 'undo-dry-run', 'undo'];
    expect(wf.on.workflow_dispatch.inputs).toEqual({
      mode: expect.objectContaining({ default: 'dry-run', type: 'choice', options }),
    });
    expect(wf.concurrency).toEqual(workflow('.github/workflows/house-seed.yml').concurrency);
  });

  it('runs with the Fly token alone; no step reads an input as shell or a database address', () => {
    expect([...new Set(read(FILE).match(/secrets\.[A-Z_]+/g))]).toEqual(['secrets.FLY_API_TOKEN']);
    for (const s of job.steps)
      expect(s.run ?? '').not.toMatch(/\$\{\{|DATABASE_URL|DIRECT_URL|printenv/);
    for (const bad of ['', 'apply; ls', '--apply'])
      expect(runStep('Validate inputs', bad).status).toBe(1);
    for (const good of ['dry-run', 'apply', 'undo-dry-run', 'undo'])
      expect(runStep('Validate inputs', good).status).toBe(0);
  });

  it('stops before the swap when the live server has other words, no script, or no answer', () => {
    const at = (texts: string[], script = SCRIPT) =>
      [
        `${sum('js')}  /app/${script}`,
        ...FILES.map((f, i) => `${sum(texts[i])}  /app/dist/house-seed/${f}`),
      ].join('\r\n');
    const ours = FILES.map(read);
    const right = runStep(CHECK, '', at(ours));
    expect(right.status).toBe(0);
    expect(right.calls).toBe(
      `ssh console -a app -C sha256sum /app/${SCRIPT} ${FILES.map((f) => `/app/dist/house-seed/${f}`).join(' ')}`,
    );
    for (const out of [at([ours[0], 'x']), at(['x', ours[1]]), at(ours, 'dist/main.js'), ''])
      expect(runStep(CHECK, '', out).status).toBe(1);
  });

  it.each([
    ['dry-run', '', 'looked, nothing written'],
    ['apply', ' --apply', 'written'],
    ['undo-dry-run', ' --undo', 'looked, nothing written'],
    ['undo', ' --undo --apply', 'taken back'],
  ])('%s gives the script exactly its own flags and the approval of main', (mode, flags, did) => {
    const line = `[house-words] ${did}: ${COUNTS}`;
    const r = runStep(RUN, mode, `Connecting...\r\n${SECRET}\r\n${line}\r`);
    const approved = `clinic-programs.v2:${sum(read(FILES[0]))}`;
    expect(r.calls).toBe(
      `ssh console -a app -C env CLINIC_SEED_TARGET=production CLINIC_PROGRAMS_SEED_APPROVED=${approved} node /app/${SCRIPT}${flags}`,
    );
    // The log is public: the script's own line and nothing else.
    expect([r.status, r.log]).toEqual([0, `${line}\n`]);
    expect(r.summary).toBe(`### House words (${mode})\n\n    ${line}\n`);
  });

  it('is red when the script fails, says nothing, or did the other thing', () => {
    for (const [mode, out, code] of [
      ['apply', `[house-words] written: ${COUNTS}`, 1],
      ['apply', `[house-words] looked, nothing written: ${COUNTS}`, 0],
      ['undo', `[house-words] written: ${COUNTS}`, 0],
      ['dry-run', '', 0],
    ] as const)
      expect([mode, runStep(RUN, mode, out, code).status]).toEqual([mode, 1]);
  });
});

describe('the script is in the image, and only the workflow runs it', () => {
  it('the House Seed compile makes it, and the build fails without it or its words', () => {
    const { config } = ts.readConfigFile(join(ROOT, 'tsconfig.house-seed.json'), (p) =>
      ts.sys.readFile(p),
    );
    expect(config.include).toContain('scripts/swap-program-words.ts');
    const [build, runtime] = read('Dockerfile').split('AS runtime');
    for (const f of FILES) {
      expect(build).toContain(`cp ${f} dist/house-seed/${f}`);
      expect(runtime).toContain(`test -f dist/house-seed/${f}`);
    }
    expect(runtime).toContain(`test -f ${SCRIPT}`);
  });

  it('no release step, package script or other workflow names it', () => {
    const others = readdirSync(join(ROOT, '.github/workflows')).map(
      (f) => `.github/workflows/${f}`,
    );
    const named = [...others, 'package.json', 'fly.toml', 'scripts/release.sh'].filter((f) =>
      read(f).includes('swap-program-words'),
    );
    expect(named).toEqual([FILE]);
  });
});
