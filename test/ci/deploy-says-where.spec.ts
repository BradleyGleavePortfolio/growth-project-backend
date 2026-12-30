// A release says where it breaks and does not stop on Sentry. When only the image did not get
// ready on Fly's build machine, the step builds it once more on GitHub's machine.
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

// The wording of a real one: every layer was sent, then the line to Fly's build machine broke.
const SENDING_FAILED = [
  ...HEAD,
  '#23 DONE 4.1s',
  '#24 exporting to image',
  '#24 pushing layers for registry.fly.io/sample-app:sha-1 4.8s done',
  '#24 pushing manifest for registry.fly.io/sample-app:sha-1 0.1s done',
  '#24 DONE 5.5s',
  '--> Build Summary:  (\u200b)',
  `${BUILD_FAILED} failed to list workers: Unavailable: error reading from server: EOF`,
];
const REFUSED = ['Error: unauthorized'];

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
  ['the image was sent, then the line to the builder broke', SENDING_FAILED, SAYS.push],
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
  [
    'a first try of the build failed, the second one worked, then flyctl was refused',
    [...STEP_FAILED.slice(0, -1), ...BUILT.slice(0, -1), 'Error: made-up refusal'],
    SAYS.unknown,
  ],
  [
    'the release command was done, then flyctl was refused before it touched a machine',
    [...RELEASED.slice(0, -3), 'Error: made-up refusal'],
    SAYS.machines,
  ],
  ['flyctl was refused before it did anything', REFUSED, SAYS.unknown],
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

describe('deploy-failure-stage.sh --word: "image" only when flyctl itself ended at the image', () => {
  const wordOf = (lines: string[]) => stageOf(['--word', fileWith(lines.join('\n'))]);
  const AT_THE_IMAGE = [SAYS.build, SAYS.push, inStep('[build 12/16]'), inStep('[runtime  8/10]')];

  it.each(SAMPLES)('%s', (_name, lines, sentence) => {
    expect(wordOf(lines)).toEqual(said(AT_THE_IMAGE.includes(sentence) ? 'image' : 'other'));
  });

  it.each([
    ['a build that was cut off, without the last word of flyctl', STEP_FAILED.slice(0, -1)],
    ['another last word of flyctl after it', [...STEP_FAILED, 'Error: made-up']],
    ['a release command after it', [...STEP_FAILED, ...BUILT.slice(-1)]],
    ['the page of the release after it', [...STEP_FAILED, ...BUILT.slice(-3)]],
    ['the same words from a log of the app', [...RELEASE_FAILED, STEP_FAILED.slice(-1)[0]]],
  ])('%s: other', (_name, lines) => {
    expect(wordOf(lines)).toEqual(said('other'));
  });

  it('a missing file, no file and a folder: other', () => {
    for (const args of [[join(scratch(), 'gone.log')], [], [''], [scratch()]])
      expect(stageOf(['--word', ...args])).toEqual(said('other'));
  });

  it('a hostile file puts nothing of itself into the word', () => {
    expect(wordOf([...HOSTILE, ...STEP_FAILED])).toEqual(said('image'));
    expect(wordOf([...STEP_FAILED, ...HOSTILE])).toEqual(said('other'));
  });
});

const why = (what: string) => `What flyctl said: ${what}.`;
const NO_REASON = why('none of the known reasons');
const LOST = why('the connection to the build machine was lost');
const ENDED = why('the release command ended with an error');
const TIME = why('time ran out');
const LOGIN = why('the login or the token was refused');
const BLOCKED = why('Fly has blocked the app or the organization (billing or a limit)');
const NO_BUILDER = why('no build machine was to be had');
const NO_MACHINE = why('a machine could not be made or started');
const ARGUMENT = why('it does not know one of its arguments');

describe('deploy-failure-stage.sh --why: one fixed sentence on the last error of flyctl', () => {
  const NO_RELEASE = 'Error: release command failed - aborting deployment.';
  const whyOf = (lines: string[]) => stageOf(['--why', fileWith(lines.join('\n'))]);

  it.each([
    [LOGIN, 'Error: unauthorized'],
    [LOGIN, 'Error: your flyctl session has expired. Run `fly auth login` to log in again'],
    [LOGIN, `${BUILD_FAILED} failed to push registry.fly.io/x:y: unexpected status: 403 Forbidden`],
    [TIME, HEALTH_FAILED.slice(-1)[0]],
    [
      TIME,
      `${NO_RELEASE} error waiting for release_command machine 6e82 to finish running: timeout`,
    ],
    [TIME, 'Error: context deadline exceeded'],
    [LOST, SENDING_FAILED.slice(-1)[0]],
    [LOST, `${BUILD_FAILED} read tcp: connection reset by peer`],
    [NO_BUILDER, `${BUILD_FAILED} provisioning Depot builder: context deadline exceeded`],
    [
      NO_BUILDER,
      'Error: failed to fetch an image or build from source: docker is unavailable to build the deployment image',
    ],
    [
      NO_BUILDER,
      'Error: failed to fetch an image or build from source: Could not find App "fly-builder-x"',
    ],
    [
      BLOCKED,
      'Error: Your organization has reached its limit of 5 Machines. Request a higher limit at x',
    ],
    [
      BLOCKED,
      'Error: 403: your account has overdue invoices, please update your billing information',
    ],
    [ARGUMENT, 'Error: unknown flag: --builder-pool'],
    [NO_MACHINE, 'Error: error creating a new machine: failed to launch VM: made-up'],
    [
      NO_MACHINE,
      `${NO_RELEASE} error running release_command machine: error creating a release_command machine: made-up`,
    ],
    [NO_MACHINE, 'Error: smoke checks for 6e83 failed: the app appears to be crashing'],
    [ENDED, RELEASE_FAILED.slice(-1)[0]],
    [NO_REASON, 'Error: made-up refusal'],
    // The text of a build step can hold any word: it is no reason.
    [
      NO_REASON,
      `${BUILD_FAILED} failed to solve: process "/bin/sh -c x --timeout 1 token expired billing" did not complete successfully: exit code: 1`,
    ],
    // An error at Fly's store is none at the build machine.
    [NO_REASON, `${BUILD_FAILED} failed to push registry.fly.io/x:y: EOF`],
  ])('%s <- %s', (sentence, line) => {
    expect(whyOf([...HEAD, line])).toEqual(said(sentence));
  });

  it('only the last error of flyctl itself counts, also after a release began', () => {
    expect(whyOf(RELEASE_FAILED)).toEqual(said(ENDED));
    expect(whyOf(HEALTH_FAILED)).toEqual(said(TIME));
    expect(whyOf(['Error: unauthorized', ...STEP_FAILED])).toEqual(said(NO_REASON));
    expect(whyOf(['#23 1.0 Error: unauthorized', '  app[1] Error: timeout'])).toEqual(
      said(NO_REASON),
    );
  });

  it('a missing file, no file, a folder and an empty file: none of the known reasons', () => {
    for (const args of [[join(scratch(), 'gone.log')], [], [''], [scratch()], [fileWith('')]])
      expect(stageOf(['--why', ...args])).toEqual(said(NO_REASON));
  });

  it('a hostile error puts nothing of itself into the sentence, whatever the reason', () => {
    const cases: Array<[string, string]> = [
      ['', NO_REASON],
      ['unauthorized', LOGIN],
      ['timed out', TIME],
      ['billing', BLOCKED],
      ['failed to update machine', NO_MACHINE],
    ];
    for (const [word, sentence] of cases)
      expect(
        whyOf([...HOSTILE, `Error: ${PRIVATE.join(' ')} ${word} $(id) %s ${PRIVATE[3]}`]),
      ).toEqual(said(sentence));
  });
});

describe('fly-deploy.yml, step "Deploy to Fly": says the stage, shows nothing of the output', () => {
  type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string> };
  type Doc = { jobs: Record<string, { steps: Step[] }> };
  const doc = parseYaml(
    readFileSync(join(ROOT, '.github', 'workflows', 'fly-deploy.yml'), 'utf8'),
  ) as Doc;
  const step = doc.jobs.deploy.steps.find((s) => s.name === 'Deploy to Fly')?.run ?? '';
  const SENTRY_SAYS =
    'Sentry did not take the sourcemaps of this release; the build went on without them.';
  const WARNED = `#23 121.400 ${warning('upload')}`;

  const AGAIN =
    "The image did not get ready on Fly's build machine, and nothing was released. Building it once more, on GitHub's machine.";
  const ARGS =
    '-a sample-app --wait-timeout 5m --image-label sha-c23b9d9 ' +
    '--build-arg RELEASE_VERSION=c23b9d9 --build-arg GIT_SHA=c23b9d9 ' +
    '--build-arg SENTRY_DSN=made-up-dsn --build-arg SENTRY_ORG=made-up-org ' +
    '--build-arg SENTRY_PROJECT=made-up-project --build-secret sentry_auth_token=made-up-auth-value';
  const ON_FLY = `deploy --remote-only ${ARGS}`;
  const ON_GITHUB = `deploy --local-only --builder-pool=false ${ARGS}`;

  // GitHub runs a step without `shell:` as `bash -e <file>`, from the checkout. The stand-in
  // writes each call down and answers it with the sample and the exit code of that try.
  type Try = [lines: string[], exit: number];
  const runStep = (tries: Try[], cwd = ROOT) => {
    const dir = scratch();
    standIn(
      dir,
      'flyctl',
      [
        'echo "$*" >> "$RUNNER_TEMP/calls"',
        'n=$(grep -c . "$RUNNER_TEMP/calls")',
        'cat "$RUNNER_TEMP/try-$n.out" >&2; exit "$(cat "$RUNNER_TEMP/try-$n.exit")"',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'step.sh'), step);
    tries.forEach(([lines, exit], i) => {
      writeFileSync(join(dir, `try-${i + 1}.out`), lines.join('\n'));
      writeFileSync(join(dir, `try-${i + 1}.exit`), String(exit));
    });
    const r = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      env: {
        PATH: `${join(dir, 'bin')}:${PATH}`,
        RUNNER_TEMP: dir,
        FLY_APP: 'sample-app',
        RELEASE_SHA: 'c23b9d9',
        SENTRY_DSN: 'made-up-dsn',
        SENTRY_ORG: 'made-up-org',
        SENTRY_PROJECT: 'made-up-project',
        SENTRY_AUTH_TOKEN: 'made-up-auth-value',
      },
    });
    return {
      code: r.status,
      lines: `${r.stdout}${r.stderr}`.split('\n').filter(Boolean),
      calls: readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean),
    };
  };
  const errorLine = (exit: number) =>
    expect.stringMatching(
      new RegExp(`^::error::flyctl deploy failed \\(exit ${exit}\\)\\. Its output`),
    );
  const DONE_LINE = expect.stringMatching(/^flyctl deploy finished\. Output is not shown/);

  it('a good release: one try on Fly, and it says only that it is finished', () => {
    expect(runStep([[RELEASED, 0]])).toEqual({ code: 0, lines: [DONE_LINE], calls: [ON_FLY] });
  });

  it('a good release whose build went on without Sentry says that too', () => {
    expect(runStep([[[WARNED, ...RELEASED], 0]])).toEqual({
      code: 0,
      lines: [SENTRY_SAYS, DONE_LINE],
      calls: [ON_FLY],
    });
  });

  it.each([
    ['a build step failed', STEP_FAILED, [inStep('[build 12/16]'), NO_REASON]],
    ['the image was sent, then the line to the builder broke', SENDING_FAILED, [SAYS.push, LOST]],
  ])('%s on Fly: says where, then once more on GitHub, and that one counts', (_n, lines, first) => {
    // Without its failed steps: those would name a stage of their own.
    const hostile = HOSTILE.filter((l) => !/^#\d+ ERROR/.test(l));
    expect(
      runStep([
        [[...hostile, WARNED, ...lines], 7],
        [RELEASED, 0],
      ]),
    ).toEqual({
      code: 0,
      lines: [...first, AGAIN, DONE_LINE],
      calls: [ON_FLY, ON_GITHUB],
    });
  });

  it('the image build fails twice: stage, Sentry and exit code are those of the second try', () => {
    const second = [...HOSTILE, WARNED, ...STEP_FAILED].map((l) => l.replace(/12\/16/g, '11/16'));
    expect(
      runStep([
        [STEP_FAILED, 7],
        [second, 9],
      ]),
    ).toEqual({
      code: 9,
      lines: [
        inStep('[build 12/16]'),
        NO_REASON,
        AGAIN,
        SENTRY_SAYS,
        inStep('[build 11/16]'),
        NO_REASON,
        errorLine(9),
      ],
      calls: [ON_FLY, ON_GITHUB],
    });
  });

  it('the second try breaks in the release command: no third one', () => {
    expect(
      runStep([
        [SENDING_FAILED, 7],
        [RELEASE_FAILED, 9],
      ]),
    ).toEqual({
      code: 9,
      lines: [SAYS.push, LOST, AGAIN, SAYS.release, ENDED, errorLine(9)],
      calls: [ON_FLY, ON_GITHUB],
    });
  });

  it.each([
    ['the release command failed', RELEASE_FAILED, SAYS.release, ENDED],
    ['a machine did not get healthy', HEALTH_FAILED, SAYS.machines, TIME],
    [
      'a first build failed inside flyctl, a machine did not get healthy',
      [...STEP_FAILED.slice(0, -1), ...HEALTH_FAILED],
      SAYS.machines,
      TIME,
    ],
    ['flyctl was refused', REFUSED, SAYS.unknown, LOGIN],
    ['flyctl said nothing', [], SAYS.unknown, NO_REASON],
    [
      'the build was cut off without the last word of flyctl',
      STEP_FAILED.slice(0, -1),
      inStep('[build 12/16]'),
      NO_REASON,
    ],
  ])('%s: no second try', (_name, lines, sentence, reason) => {
    expect(runStep([[[...lines, ...(lines.length ? HOSTILE.slice(0, 1) : [])], 7]])).toEqual({
      code: 7,
      lines: [sentence, reason, errorLine(7)],
      calls: [ON_FLY],
    });
  });

  it('a failed release whose build went on without Sentry says that too', () => {
    expect(runStep([[[...HEAD, WARNED, ...HEALTH_FAILED], 7]])).toEqual({
      code: 7,
      lines: [SENTRY_SAYS, SAYS.machines, TIME, errorLine(7)],
      calls: [ON_FLY],
    });
  });

  it('a stage script that cannot run: no second try, "not known", flyctl’s own exit code', () => {
    expect(runStep([[STEP_FAILED, 7]], scratch())).toEqual({
      code: 7,
      lines: [SAYS.unknown, NO_REASON, errorLine(7)],
      calls: [ON_FLY],
    });
  });

  it('both runner-only files are written once and then only asked about, never shown', () => {
    expect(step.split('\n').filter((l) => /\blog=|\$\{log\}|flyctl deploy --/.test(l))).toEqual([
      'log="${RUNNER_TEMP}/flyctl-deploy.log"',
      'flyctl deploy --remote-only "${args[@]}" > "${log}" 2>&1 || rc=$?',
      expect.stringMatching(
        /^if .*\$\(bash scripts\/ci\/deploy-failure-stage\.sh --word "\$\{log\}" 2>\/dev\/null\)" = "image" \]; then$/,
      ),
      '  say_where "${log}"',
      '  log="${RUNNER_TEMP}/flyctl-deploy-2.log"',
      '  flyctl deploy --local-only --builder-pool=false "${args[@]}" > "${log}" 2>&1 || rc=$?',
      expect.stringMatching(/^if grep -qaE '[^']+' "\$\{log\}" 2>\/dev\/null; then$/),
      '  say_where "${log}"',
    ]);
    const body = step.slice(step.indexOf('say_where() {'), step.indexOf('\n}\n')).split('\n');
    expect(body.slice(1).map((l) => l.trim())).toEqual([
      'if ! bash scripts/ci/deploy-failure-stage.sh "$1" 2>/dev/null; then',
      `echo "${SAYS.unknown}"`,
      'fi',
      'if ! bash scripts/ci/deploy-failure-stage.sh --why "$1" 2>/dev/null; then',
      `echo "${NO_REASON}"`,
      'fi',
    ]);
  });

  it('the release tool is a known version, not the newest one of the day', () => {
    const setup = doc.jobs.deploy.steps.filter((s) => s.uses?.includes('/setup-flyctl@'));
    expect(setup.map((s) => s.with)).toEqual([{ version: '0.5.42' }]);
  });
});
