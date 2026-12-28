/**
 * CLIP-TOOLS-BE: the one button that loads the bought clips. The owner approves each run, the log is public,
 * and the films are licensed: this reads the workflow as text, and with ffmpeg runs its own steps.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as parseYaml } from 'js-yaml';
import { SELLERS, wanted } from '../../scripts/clips/clip-map';
import { film, KEY, newFolder, Storage, withFilms } from './stand-ins';

const ROOT = join(__dirname, '..', '..');
const raw = readFileSync(join(ROOT, '.github/workflows/clips-load.yml'), 'utf8');
type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
};
type Job = Pick<Step, 'if' | 'env'> & { environment?: string; needs?: string; steps: Step[] };
type Input = { type: string; default?: string; options?: string[] };
const workflow = parseYaml(raw) as {
  on: { workflow_dispatch: { inputs: Record<string, Input> } };
  permissions: unknown;
  concurrency: { 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
};
const job = workflow.jobs['clips-load'];
const step = (name: string): Step => job.steps.find((each) => each.name?.startsWith(name)) ?? {};
const secretsOf = (each: Step): string[] =>
  [...JSON.stringify(each).matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);

/** Runs one step as GitHub does, and gives what the public log shows. */
function runStep(name: string, env: Record<string, string>) {
  const folder = env.RUNNER_TEMP ?? newFolder();
  mkdirSync(folder, { recursive: true });
  const [output, summary] = [join(folder, 'output'), join(folder, 'summary')];
  for (const file of [output, summary]) writeFileSync(file, '', { flag: 'a' });
  const { PATH = '', HOME = '' } = process.env;
  const all = {
    PATH,
    HOME,
    GITHUB_ACTIONS: 'true',
    RUNNER_TEMP: folder,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  };
  return new Promise<{ status: number | null; log: string; output: string; summary: string }>(
    (done) => {
      const bash = spawn('bash', ['-e', '-c', step(name).run ?? 'exit 99'], {
        cwd: ROOT,
        env: { ...all, ...env },
      });
      let log = '';
      bash.stdout.on('data', (part: Buffer) => (log += part.toString()));
      bash.stderr.on('data', (part: Buffer) => (log += part.toString()));
      bash.on('close', (status) =>
        done({
          status,
          log,
          output: readFileSync(output, 'utf8'),
          summary: readFileSync(summary, 'utf8'),
        }),
      );
    },
  );
}

describe('clips-load.yml: who starts it and what it holds', () => {
  it('is started by hand only, looks unless told otherwise, and never stops a run on the way', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    const { inputs } = workflow.on.workflow_dispatch;
    expect(Object.keys(inputs)).toEqual(['do', 'which', 'ids']);
    expect(inputs.do).toMatchObject({
      type: 'choice',
      default: 'look',
      options: ['look', 'load', 'remove'],
    });
    expect(inputs.which).toMatchObject({
      default: 'house',
      options: ['house', 'same', 'all', 'ids'],
    });
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('runs from main only, behind the guard, in production-secrets', () => {
    expect(job.if).toBe(
      "github.ref == 'refs/heads/main' && needs.secrets-environment-guard.result == 'success'",
    );
    expect(job.environment).toBe('production-secrets');
    expect(job.needs).toBe('secrets-environment-guard');
  });

  it('no run holds an expression, so an input is never shell source; each action is pinned', () => {
    for (const each of Object.values(workflow.jobs).flatMap((one) => one.steps)) {
      expect(each.run ?? '').not.toContain('${{');
      if (each.uses) expect(each.uses).toMatch(/^actions\/(checkout|setup-node)@[0-9a-f]{40}$/);
    }
  });

  it('a secret is only in the steps that need it: not while tools are installed or films are converted', () => {
    const holds = job.steps
      .map((each) => ({ name: each.name, secrets: secretsOf(each) }))
      .filter(({ secrets }) => secrets.length > 0);
    const storage = ['SUPABASE_SERVICE_ROLE_KEY'];
    expect(holds).toEqual([
      { name: 'Look through the bought films', secrets: ['CLIPS_SOURCE_LINKS', ...storage] },
      { name: 'Load the clips', secrets: storage },
      { name: 'Take clips out', secrets: storage },
    ]);
    expect(step('Install the tools').run).toContain('npm ci --ignore-scripts');
  });

  it('takes the address of the project from this repository, so that the owner sets one secret less', () => {
    const project = readFileSync(join(ROOT, 'docs/SUPABASE_CONFIG.md'), 'utf8');
    const [, name] = /\*\*Project:\*\* `([a-z]{20})`/.exec(project) ?? [];
    expect(job.env).toEqual({ SUPABASE_URL: `https://${name}.supabase.co` });
  });

  it('no artifact, no cache, no trace of the shell, and everything is deleted, also after a failure', () => {
    expect(raw).not.toMatch(/upload-artifact|actions\/cache|cache: '?npm|set -x|printenv/);
    const last = job.steps[job.steps.length - 1];
    expect(last).toEqual({
      name: 'Delete every film and clip',
      if: 'always()',
      run: 'rm -rf -- "${RUNNER_TEMP}/clips"',
    });
    expect(step('Make and check').env?.TMPDIR).toBe('${{ runner.temp }}/clips');
  });

  const good = { DO: 'look', WHICH: 'house', IDS: '' };
  it.each<[Partial<typeof good>, string | null]>([
    [{}, 'house'],
    [{ DO: 'load', WHICH: 'all' }, 'all'],
    [{ WHICH: 'ids', IDS: 'push-003, core-001 pull-001' }, 'push-003, core-001 pull-001'],
    [{ DO: 'remove', IDS: 'push-003' }, 'push-003'],
    [{ DO: 'remove', IDS: ' , push-003,core-001, ' }, 'push-003,core-001'],
    [{ IDS: ' ' }, 'house'],
    [{ WHICH: 'ids', IDS: ' , ' }, null],
    [{ WHICH: 'ids', IDS: 'push-003\n' }, null],
    [{ IDS: '\n' }, null],
    [{ DO: 'remove' }, null],
    [{ WHICH: 'ids' }, null],
    [{ WHICH: 'ids', IDS: 'push-003; ls' }, null],
    [{ WHICH: 'ids', IDS: 'push-003\nonly=all' }, null],
    [{ WHICH: 'ids', IDS: '--look' }, null],
    [{ DO: 'wipe' }, null],
    [{ WHICH: 'everything' }, null],
    [{ DO: 'load', IDS: 'push-003' }, null],
  ])('checks its inputs: %j', async (change, only) => {
    const { status, output } = await runStep('Validate inputs', { ...good, ...change });
    expect(status).toBe(only === null ? 1 : 0);
    expect(output).toBe(only === null ? '' : `only=${only}\n`);
  });
});

withFilms('the steps of the workflow on twenty made films', () => {
  const storage = new Storage();
  beforeAll(() => storage.start());
  afterAll(() => storage.stop());

  it('looks, loads twenty, takes one out, leaves it out the second time, brings it back, and tells nothing else', async () => {
    const LOOP = ['-vf', 'trim=duration=1,split[a][b];[b]reverse[c];[a][c]concat'];
    const twenty = wanted(SELLERS.first, 'house').rows.slice(0, 20);
    const path = join(newFolder(), 'film.mp4');
    for (const { film: name } of twenty) {
      storage.files.set(
        `_in/The Pack/${name} 1080p.mp4`,
        readFileSync(film(path, LOOP, '1920x1080', 2)),
      );
    }
    storage.files.set('_in/The Pack/juggling.mp4', Buffer.from('not asked for'));
    const temp = newFolder();
    const say = { ONLY: 'house', RUNNER_TEMP: temp, GITHUB_RUN_NUMBER: '7' };
    const keys = {
      SUPABASE_URL: storage.address,
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      CLIPS_SOURCE_LINKS: '',
    };
    let log = '';
    const go = async (name: string, env: Record<string, string>) => {
      const ran = await runStep(name, { ...say, ...env });
      log += ran.log;
      expect([name, ran.status, ran.status === 0 ? '' : ran.log]).toEqual([name, 0, '']);
      return ran;
    };

    const looked = await go('Look through', { ...keys, DO: 'look' });
    expect(looked.summary).toContain('With a film: 20.');
    expect(looked.summary).toContain('Without a film in the source: 1.');
    expect(looked.summary).toContain('Films that fit no name of the list: 1.\n  juggling\n');
    expect(storage.sent).toEqual([]);

    const load = async (only: string) => {
      await go('Look through', { ...keys, DO: 'load', ONLY: only });
      await go('Make and check', { TMPDIR: join(temp, 'clips'), ONLY: only });
      const { summary } = await go('Load the clips', keys);
      await go('Delete every film', {});
      expect(existsSync(join(temp, 'clips'))).toBe(false);
      return summary
        .split('\n')
        .filter((line) => /Loaded: |left out: /.test(line))
        .slice(-2);
    };
    expect((await load('house')).pop()).toBe(
      'Clips found: 20. Loaded: 20. Left out: 0. Without a clip: 372.',
    );
    expect(
      [...storage.files.keys()].filter((name) => /^[a-z]+-\d{3}\.mp4$/.test(name)),
    ).toHaveLength(20);
    expect(storage.files.get('_check/run-7/sheet-01.jpg')?.length).toBeGreaterThan(20_000);

    await go('Take clips out', { ...keys, ONLY: 'push-003' });
    expect(storage.deleted).toEqual(['push-003.mp4']);
    expect(await load('house')).toEqual([
      '  push-003  Push Up  left out: it was taken out before, put its id into ids to bring it back',
      'Clips found: 20. Loaded: 0. Left out: 1. Without a clip: 373.',
    ]);
    expect((await load('push-003')).pop()).toBe(
      'Clips found: 1. Loaded: 1. Left out: 0. Without a clip: 372.',
    );
    for (const never of [storage.address, KEY, 'token', 'The Pack', temp])
      expect(log).not.toContain(never);
  }, 900_000);
});
