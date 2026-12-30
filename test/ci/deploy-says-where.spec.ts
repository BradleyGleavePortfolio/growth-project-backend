// A release says where it breaks and does not stop on Sentry.
// Runs the REAL scripts and the REAL "Deploy to Fly" step of fly-deploy.yml with a stand-in
// `npx` or `flyctl` first on PATH: no network, no Sentry, no Fly. The sample outputs are made up
// after the public wording of BuildKit's plain progress and of flyctl.

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const UPLOAD = join(ROOT, 'scripts', 'sentry-upload-sourcemaps.sh');
const STAGE = join(ROOT, 'scripts', 'ci', 'deploy-failure-stage.sh');
const PATH = process.env.PATH ?? '';
const warning = (call: string) =>
  `[sentry] WARNING: sourcemaps not uploaded (${call}), the build goes on`;

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-says-where-'));
  dirs.push(dir);
  return dir;
};
const standIn = (dir: string, name: string, body: string) => {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('sentry-upload-sourcemaps.sh: best effort, never the reason a build stops', () => {
  const RELEASE = 'c23b9d9f3fcc106b92c061ceb7d04d7ec53038d7';
  const SENTRY = {
    SENTRY_AUTH_TOKEN: 'made-up-auth-value',
    SENTRY_DSN: 'https://made-up-key@sentry.example.test/1',
    SENTRY_ORG: 'made-up-org',
    SENTRY_PROJECT: 'made-up-project',
    RELEASE_VERSION: RELEASE,
  };
  const NEW = `--yes @sentry/cli@2.39.0 releases new ${RELEASE}`;
  const SEND = `--yes @sentry/cli@2.39.0 sourcemaps upload --release ${RELEASE} dist`;
  const FINALIZE = `--yes @sentry/cli@2.39.0 releases finalize ${RELEASE}`;
  const STARTED = `[sentry] uploading sourcemaps from dist for release ${RELEASE}`;

  const run = (env: Record<string, string>, dist = true) => {
    const dir = scratch();
    // Writes each call down; REFUSE and SLOW are patterns for the call that fails or hangs.
    standIn(
      dir,
      'npx',
      [
        'echo "$*" >> "$CALLS"',
        'if [ -n "${SLOW:-}" ] && [[ "$*" == *"$SLOW"* ]]; then sleep 30; fi',
        'if [ -n "${REFUSE:-}" ] && [[ "$*" == *"$REFUSE"* ]]; then exit 1; fi',
      ].join('\n'),
    );
    if (dist) mkdirSync(join(dir, 'dist'));
    const calls = join(dir, 'calls.log');
    const r = spawnSync('bash', [UPLOAD, 'dist'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 25000,
      env: { PATH: `${join(dir, 'bin')}:${PATH}`, HOME: dir, CALLS: calls, ...env },
    });
    return {
      code: r.status,
      lines: `${r.stdout}${r.stderr}`.split('\n').filter(Boolean),
      calls: existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [],
    };
  };

  it.each([
    ['new', 'releases new', [NEW]],
    ['upload', 'sourcemaps upload', [NEW, SEND]],
    ['finalize', 'releases finalize', [NEW, SEND, FINALIZE]],
  ])('call "%s" refused: one fixed line, no later call, exit 0', (name, pattern, calls) => {
    const r = run({ ...SENTRY, REFUSE: pattern });
    expect(r.lines).toEqual([STARTED, warning(name)]);
    expect(r.calls).toEqual(calls);
    expect(r.code).toBe(0);
  });

  it('a call that hangs is ended at the limit: the same fixed line, no later call, exit 0', () => {
    const r = run({ ...SENTRY, SLOW: 'sourcemaps upload', SENTRY_CALL_LIMIT_SECONDS: '1' });
    expect(r.lines).toEqual([STARTED, warning('upload')]);
    expect(r.calls).toEqual([NEW, SEND]);
    expect(r.code).toBe(0);
  }, 30000);

  it('the limit is two minutes when nobody sets it, and the image build does not set it', () => {
    expect(readFileSync(UPLOAD, 'utf8')).toContain('"${SENTRY_CALL_LIMIT_SECONDS:-120}"');
    for (const file of ['Dockerfile', 'fly.toml', '.github/workflows/fly-deploy.yml'])
      expect(readFileSync(join(ROOT, file), 'utf8')).not.toContain('SENTRY_CALL_LIMIT_SECONDS');
  });

  it('all three calls fine: no warning, the success line, exit 0', () => {
    const r = run(SENTRY);
    expect(r.lines).toEqual([STARTED, `[sentry] sourcemaps uploaded for release ${RELEASE}`]);
    expect(r.calls).toEqual([NEW, SEND, FINALIZE]);
    expect(r.code).toBe(0);
  });

  it.each(['SENTRY_AUTH_TOKEN', 'SENTRY_DSN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'RELEASE_VERSION'])(
    'without %s it still does nothing and exits 0',
    (name) => {
      const r = run({ ...SENTRY, [name]: '' });
      expect(r.calls).toEqual([]);
      expect(r.lines.join('\n')).toContain('skipping sourcemap upload');
      expect(r.lines.join('\n')).not.toContain('WARNING');
      expect(r.code).toBe(0);
    },
  );

  it('a missing dist folder still stops the build', () => {
    const r = run(SENTRY, false);
    expect(r.calls).toEqual([]);
    expect(r.lines).toEqual(['[sentry] dist not found — run npm run build first.']);
    expect(r.code).toBe(1);
  });
});

const inStep = (step: string) => `Where it broke: while building the image, in step ${step}.`;
const SAYS = {
  build: 'Where it broke: while building the image, step not known.',
  push: "Where it broke: after the build steps, while sending the image to Fly's store.",
  release: 'Where it broke: in the release command (database changes).',
  machines: 'Where it broke: while starting the machines or in the health check.',
  unknown: 'Where it broke: not known.',
};

const BUILD_FAILED = 'Error: failed to fetch an image or build from source: error building:';
const HEAD = [
  '==> Verifying app config',
  '--> Verified app config',
  '==> Building image with Depot',
  '#1 [internal] load build definition from Dockerfile',
  '#1 DONE 0.1s',
  '#17 [runtime  8/10] RUN npm pkg delete scripts.prepare     && npm ci --omit=dev',
  '#19 [build  8/16] RUN npm ci --no-audit --no-fund',
  '#19 DONE 33.8s',
  '#23 [build 12/16] RUN --mount=type=secret,id=sentry_auth_token     bash ./scripts/sentry-upload-sourcemaps.sh dist',
];
const BUILT = [
  ...HEAD,
  '#23 DONE 4.1s',
  '#30 exporting to image',
  '#30 pushing layers 9.1s done',
  '#30 DONE 26.9s',
  '--> Building image done',
  'image size: 212 MB',
  '',
  'Watch your deployment at https://fly.io/apps/sample-app/monitoring',
  '',
  'Running sample-app release_command: bash ./scripts/release.sh',
];
const RELEASED = [
  ...BUILT,
  '✔ release_command 6e82 completed successfully',
  '-------',
  "Updating existing machines in 'sample-app' with rolling strategy",
  '> [1/2] Checking health of machine 6e83',
];
const STEP_FAILED = [
  ...HEAD,
  '#23 1.402 error: made-up refusal',
  '#23 ERROR: process "/bin/sh -c bash ./scripts/x.sh dist" did not complete successfully: exit code: 1',
  '#17 CANCELED',
  '------',
  ' > [build 12/16] RUN --mount=type=secret,id=sentry_auth_token:',
  '1.402 error: made-up refusal',
  '------',
  `${BUILD_FAILED} failed to solve: process "/bin/sh -c bash ./scripts/x.sh dist" did not complete successfully: exit code: 1`,
];
const RELEASE_FAILED = [
  ...BUILT,
  '✖ release_command failed',
  'Error release_command failed running on machine 6e82 with exit code 1.',
  'Checking logs: fetching the last 100 lines below:',
  '  2026-12-30T00:02:58Z app[6e82] sjc [info] Error: P3009 made-up line of the database tool',
  'Error: release command failed - aborting deployment. machine 6e82 exited with non-zero status of 1',
];
const HEALTH_FAILED = [
  ...RELEASED,
  '✖ [1/2] Machine 6e83 did not pass its checks',
  'Error: failed to update machine 6e83: Unrecoverable error: timeout reached waiting for health checks to pass for machine 6e83',
];

const SAMPLES: Array<[string, string[], string]> = [
  ['a build step failed', STEP_FAILED, inStep('[build 12/16]')],
  [
    'a step of the runtime stage failed, its number padded with a second space',
    [
      ...HEAD,
      '#17 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
      '#23 CANCELED',
      `${BUILD_FAILED} failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1`,
    ],
    inStep('[runtime  8/10]'),
  ],
  [
    'the build failed before its first numbered step',
    [
      '#4 [internal] load metadata for docker.io/library/node:22-bookworm-slim',
      '#4 ERROR: failed to do request: made-up registry trouble',
      `${BUILD_FAILED} failed to solve: made-up registry trouble`,
    ],
    SAYS.build,
  ],
  ['no builder answered', [...HEAD.slice(0, 3), `${BUILD_FAILED} no builder`], SAYS.build],
  [
    'the builder could not send the image',
    [
      ...HEAD,
      '#23 DONE 4.1s',
      '#30 exporting to image',
      '#30 pushing layers',
      '#30 ERROR: failed to push registry.fly.io/sample-app:sha-1: unexpected status 500',
      `${BUILD_FAILED} failed to solve: failed to push registry.fly.io/sample-app:sha-1: unexpected status 500`,
    ],
    SAYS.push,
  ],
  [
    'flyctl could not send the image itself',
    [
      ...HEAD,
      '#23 DONE 4.1s',
      '--> Building image done',
      '==> Pushing image to fly',
      'Error: failed to fetch an image or build from source: error pushing image to registry: made-up',
    ],
    SAYS.push,
  ],
  ['the release command failed', RELEASE_FAILED, SAYS.release],
  [
    'the release command was cut off without a last line',
    [...BUILT, 'Waiting for 6e82 to have state: destroyed'],
    SAYS.release,
  ],
  ['a machine did not get healthy', HEALTH_FAILED, SAYS.machines],
  [
    'a first try of the build failed, the second one worked, then a machine did not get healthy',
    [...STEP_FAILED.slice(0, -1), ...HEALTH_FAILED],
    SAYS.machines,
  ],
  ['flyctl was refused before it did anything', ['Error: unauthorized'], SAYS.unknown],
  ['an empty file', [], SAYS.unknown],
];

// Everything that must never come out of the runner-only file, at every place a line can carry it.
const PRIVATE = [
  'someone@example.test',
  '203.0.113.77',
  'db.example.test:5432',
  'made-up-token-Zm9vYmFyYmF6cXV4',
  '12 Sample Street',
];
const HOSTILE = [
  `#40 [build 13/16 ${PRIVATE[3]}] RUN echo ${PRIVATE[0]}`,
  `#41 [build 13/16]${PRIVATE[3]}`,
  `#42 [${PRIVATE[3]} 1/2] RUN true`,
  `#43 [build 5551234567/1] RUN true`,
  ...[40, 41, 42, 43].map((n) => `#${n} ERROR: ${PRIVATE.join(' ')}`),
  `Error: ${PRIVATE.join(' ')} $(echo expanded) \`echo expanded\` %s%n`,
  `::error::${PRIVATE.join(' ')}`,
];

const stageOf = (args: string[]) => {
  const r = spawnSync('bash', [STAGE, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const fileWith = (text: string | Buffer) => {
  const file = join(scratch(), 'sample.log');
  writeFileSync(file, text);
  return file;
};
const said = (sentence: string) => ({ code: 0, out: `${sentence}\n`, err: '' });

describe('deploy-failure-stage.sh: one fixed sentence, never a piece of the file', () => {
  it.each(SAMPLES)('%s', (_name, lines, sentence) => {
    expect(stageOf([fileWith(lines.join('\n'))])).toEqual(said(sentence));
  });

  it('reads through colours and carriage returns', () => {
    const text = STEP_FAILED.map((l) => `\u001b[31m${l.replace(' ', '\u001b[0m ')}\r`).join('\n');
    expect(stageOf([fileWith(text)])).toEqual(said(inStep('[build 12/16]')));
  });

  it('a missing file, no file, a folder and unreadable bytes: not known, exit 0, nothing else', () => {
    const junk = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) % 256));
    for (const args of [[join(scratch(), 'gone.log')], [], [''], [scratch()], [fileWith(junk)]])
      expect(stageOf(args)).toEqual(said(SAYS.unknown));
  });

  it('a hostile file puts nothing of itself into the output, whatever the stage', () => {
    const cases: Array<[string[], string]> = [
      [[...HOSTILE], SAYS.build],
      [[...HOSTILE, ...STEP_FAILED], inStep('[build 12/16]')],
      [[...HEAD, ...HOSTILE, `${BUILD_FAILED} ${PRIVATE.join(' ')}`], SAYS.build],
      [[...BUILT, ...HOSTILE], SAYS.release],
      [[...RELEASED, ...HOSTILE], SAYS.machines],
    ];
    for (const [lines, sentence] of cases) {
      const r = stageOf([fileWith(lines.join('\n'))]);
      expect(r).toEqual(said(sentence));
      for (const secret of [...PRIVATE, 'expanded', '5551234567'])
        expect(r.out).not.toContain(secret);
    }
  });
});

describe('fly-deploy.yml, step "Deploy to Fly": says the stage, shows nothing of the output', () => {
  type Step = { name?: string; run?: string };
  type Doc = { jobs: Record<string, { steps: Step[] }> };
  const doc = parseYaml(
    readFileSync(join(ROOT, '.github', 'workflows', 'fly-deploy.yml'), 'utf8'),
  ) as Doc;
  const step = doc.jobs.deploy.steps.find((s) => s.name === 'Deploy to Fly')?.run ?? '';
  const SENTRY_SAYS =
    'Sentry did not take the sourcemaps of this release; the build went on without them.';
  const WARNED = `#23 121.400 ${warning('upload')}`;

  // GitHub runs a step without `shell:` as `bash -e <file>`, from the checkout.
  const runStep = (lines: string[], exit: number, cwd = ROOT) => {
    const dir = scratch();
    standIn(dir, 'flyctl', 'cat "$SAMPLE"; exit "$FLYCTL_EXIT"');
    writeFileSync(join(dir, 'step.sh'), step);
    writeFileSync(join(dir, 'sample.log'), lines.join('\n'));
    const r = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      env: {
        PATH: `${join(dir, 'bin')}:${PATH}`,
        RUNNER_TEMP: dir,
        SAMPLE: join(dir, 'sample.log'),
        FLYCTL_EXIT: String(exit),
        FLY_APP: 'sample-app',
        RELEASE_SHA: 'c23b9d9f3fcc106b92c061ceb7d04d7ec53038d7',
      },
    });
    return { code: r.status, lines: `${r.stdout}${r.stderr}`.split('\n').filter(Boolean) };
  };
  const ERROR_LINE = expect.stringMatching(
    /^::error::flyctl deploy failed \(exit 7\)\. Its output/,
  );
  const DONE_LINE = expect.stringMatching(/^flyctl deploy finished\. Output is not shown/);

  it('a failed release: the stage, then the error line of before, and flyctl’s own exit code', () => {
    expect(runStep([...HOSTILE, ...STEP_FAILED], 7)).toEqual({
      code: 7,
      lines: [inStep('[build 12/16]'), ERROR_LINE],
    });
  });

  it('a failed release whose build went on without Sentry says that too', () => {
    expect(runStep([...HEAD, WARNED, ...HEALTH_FAILED], 7)).toEqual({
      code: 7,
      lines: [SENTRY_SAYS, SAYS.machines, ERROR_LINE],
    });
  });

  it('a good release says only that it is finished, and that Sentry was left out when it was', () => {
    expect(runStep(RELEASED, 0)).toEqual({ code: 0, lines: [DONE_LINE] });
    expect(runStep([WARNED, ...RELEASED], 0)).toEqual({ code: 0, lines: [SENTRY_SAYS, DONE_LINE] });
  });

  it('a stage script that cannot run gives "not known" and leaves the exit code alone', () => {
    expect(runStep(STEP_FAILED, 7, scratch())).toEqual({
      code: 7,
      lines: [SAYS.unknown, ERROR_LINE],
    });
  });

  it('the runner-only file is written once and then only asked about, never shown', () => {
    const uses = step.split('\n').filter((l) => l.includes('flyctl-deploy.log'));
    expect(uses).toEqual([
      expect.stringMatching(/--build-secret .*> "\$\{RUNNER_TEMP\}\/flyctl-deploy\.log" 2>&1/),
      expect.stringMatching(/^if grep -qaE '[^']+' "\$\{RUNNER_TEMP\}\/flyctl-deploy\.log"/),
      expect.stringMatching(
        /^ +if ! bash scripts\/ci\/deploy-failure-stage\.sh "\$\{RUNNER_TEMP\}\/flyctl-deploy\.log" 2>\/dev\/null; then$/,
      ),
    ]);
  });
});
