// PRODUCTION-SECRETS-ENV-BE (owner decision ALM-D11 op 1): the operator workflows that write
// production secrets, database URLs and launch flags, or open a shell on a production machine,
// run their one real job in the `production-secrets` environment (the owner approves each run),
// behind a first job that runs scripts/ci/secrets-environment-guard.sh. Code deploys stay on
// `production` (fly-deploy.yml, automatic after its evidence gate: #ALM-E7, ALM-D7 op 2).

import { readdirSync, readFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { join } from 'path';

import { RETURN_URL_NAMES } from './without-return-urls';

const ROOT = join(__dirname, '..', '..');
const WF_DIR = join(ROOT, '.github', 'workflows');
const read = (file: string): string => readFileSync(join(WF_DIR, file), 'utf8');

type Step = { name?: string; uses?: string; run?: string; with?: unknown; env?: unknown };
type Job = {
  environment?: string | { name?: string };
  needs?: string | string[];
  if?: string;
  steps?: Step[];
  [key: string]: unknown;
};
type Workflow = { permissions?: unknown; jobs: Record<string, Job> };
const load = (file: string): Workflow => parseYaml(read(file)) as Workflow;

const GUARD_ID = 'secrets-environment-guard';
const SECRETS_ENV = 'production-secrets';
const SUCCESS = "needs.secrets-environment-guard.result == 'success'";

// file -> its bound job id
const MOVED: Record<string, string> = {
  'fly-secrets-set.yml': 'fly-secrets-set',
  'fly-db-secrets-set.yml': 'fly-db-secrets-set',
  'fly-apple-signin-set.yml': 'set-secrets',
  'fly-launch-env-set.yml': 'set',
  'fly-recent-auth-set.yml': 'set-secrets',
  'fly-env-sync.yml': 'fly-env-sync',
  'fly-env-truth.yml': 'fly-env-truth',
  'house-seed.yml': 'house-seed',
  'name-cleanup.yml': 'name-cleanup',
  'clips-load.yml': 'clips-load',
  'recipes-load.yml': 'recipes-load',
  'food-list.yml': 'food-list',
  'house-words.yml': 'house-words',
};
// LIST-LOAD-BE: a job that builds a public file before the approval. It reads no secret and binds no environment.
const BEFORE: Record<string, string> = { 'food-list.yml': 'list' };
// The bound job's exact if. The last six keep a main-only condition in front of the guard's.
const BOUND_IF: Record<string, string> = {
  'house-seed.yml': `github.ref == 'refs/heads/main' && ${SUCCESS}`,
  'name-cleanup.yml': `github.ref == 'refs/heads/main' && ${SUCCESS}`,
  'clips-load.yml': `github.ref == 'refs/heads/main' && ${SUCCESS}`,
  'recipes-load.yml': `github.ref == 'refs/heads/main' && ${SUCCESS}`,
  'food-list.yml': `github.ref == 'refs/heads/main' && ${SUCCESS} && needs.list.result == 'success'`,
  'house-words.yml': `github.ref == 'refs/heads/main' && ${SUCCESS}`,
};

const GUARD_JOB = {
  name: 'Production-secrets environment guard',
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 5,
  permissions: { contents: 'read', actions: 'read' },
  steps: [
    {
      uses: 'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10',
      with: { 'persist-credentials': false },
    },
    {
      name: 'Refuse unless production-secrets is protected',
      env: {
        GH_TOKEN: '${{ github.token }}',
        GH_REPO: '${{ github.repository }}',
        REQUIRED_ENVIRONMENT: SECRETS_ENV,
      },
      run: 'bash scripts/ci/secrets-environment-guard.sh',
    },
  ],
};

const envName = (j: Job): string | undefined =>
  typeof j.environment === 'string' ? j.environment : j.environment?.name;
const needsList = (j: Job): string[] =>
  j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs];

describe('the production secrets, flag and shell workflows wait for the owner in production-secrets (ALM-D11 op 1)', () => {
  it.each(Object.entries(MOVED))('%s: the guard job first, then %s behind it', (file, bound) => {
    const wf = load(file);
    const before = BEFORE[file] ? [BEFORE[file]] : [];
    expect(Object.keys(wf.jobs)).toEqual([GUARD_ID, ...before, bound]);
    for (const id of before) {
      expect(envName(wf.jobs[id])).toBeUndefined();
      expect(JSON.stringify(wf.jobs[id])).not.toMatch(/secrets\.|flyctl/);
    }

    // The guard: exactly this job, bound to no environment, no if, no continue-on-error, no secret.
    expect(wf.jobs[GUARD_ID]).toEqual(GUARD_JOB);
    expect(read(file)).toContain(
      '- uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3',
    );

    // The bound job: in production-secrets, the same name the guard checks, only after it passes.
    const job = wf.jobs[bound];
    expect(job.environment).toBe(SECRETS_ENV);
    expect(job.environment).toBe(
      (wf.jobs[GUARD_ID].steps?.[1].env as Record<string, string>).REQUIRED_ENVIRONMENT,
    );
    expect(job.needs).toEqual(before.length > 0 ? [GUARD_ID, ...before] : GUARD_ID);
    expect(job.if).toBe(BOUND_IF[file] ?? SUCCESS);

    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(read(file)).not.toContain('secrets.GITHUB_TOKEN');
  });
});

describe('class: who can reach production credentials without the owner (every workflow file)', () => {
  const files = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
  const jobs = files.flatMap((file) =>
    Object.entries(load(file).jobs ?? {}).map(([id, job]) => ({ file, id, job })),
  );
  const key = (x: { file: string; id: string }) => `${x.file}#${x.id}`;

  it('only Fly Deploy binds to production', () => {
    const bound = jobs.filter((x) => envName(x.job) === 'production').map(key);
    expect(bound).toEqual(['fly-deploy.yml#deploy']);
  });

  it('every job in production-secrets needs the guard job of its own file and runs only on its success', () => {
    const inSecrets = jobs.filter((x) => envName(x.job) === SECRETS_ENV);
    expect(inSecrets.map(key).sort()).toEqual(
      Object.entries(MOVED)
        .map(([f, id]) => `${f}#${id}`)
        .sort(),
    );
    for (const x of inSecrets) {
      expect(needsList(x.job)).toContain(GUARD_ID);
      expect(x.job.if ?? '').toContain(SUCCESS);
      expect(load(x.file).jobs[GUARD_ID]).toEqual(GUARD_JOB);
    }
  });

  it('every job that reads a secret the eight read is Fly Deploy, Fly Secrets List or behind the guard', () => {
    // The names the eight workflows read, from their own text.
    const eight = Object.keys(MOVED);
    // The eight, name-cleanup.yml since 2026-12-22, clips-load.yml since 2026-12-27, recipes-load.yml since 2026-12-28,
    // food-list.yml since 2026-12-30, house-words.yml since 2027-01-02.
    expect(eight).toHaveLength(13);
    const names = new Set(
      // The two Stripe Connect address names (CONNECT-RETURN-URLS-BE) are checked with these, not counted.
      eight
        .flatMap((f) => [...read(f).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))
        .filter((n) => !RETURN_URL_NAMES.includes(n)),
    );
    // 49 since STRIPE-CONNECT-SECRET-PATH-BE: Fly Env Sync reads STRIPE_CONNECT_WEBHOOK_SECRET.
    // 50 since STRIPE-PUBLISHABLE-PATH-BE: Fly Secrets Set reads STRIPE_PUBLISHABLE_KEY.
    // 51 since CLIP-TOOLS-BE: Clips Load reads CLIPS_SOURCE_LINKS.
    expect(names.size).toBe(51);
    const readers = jobs.filter((x) =>
      [...JSON.stringify(x.job).matchAll(/secrets\.([A-Z0-9_]+)/g)].some(
        (m) => names.has(m[1]) || RETURN_URL_NAMES.includes(m[1]),
      ),
    );
    const allowed = new Set([
      'fly-deploy.yml#deploy', // FLY_API_TOKEN and SENTRY_DSN: the code deploy, automatic (ALM-D7 op 2)
      'fly-secrets-list.yml#list', // FLY_API_TOKEN: names and digests only, no environment (Found, not fixed)
    ]);
    for (const x of readers) {
      if (allowed.has(key(x))) continue;
      expect([key(x), envName(x.job)]).toEqual([key(x), SECRETS_ENV]);
      expect(needsList(x.job)).toContain(GUARD_ID);
      expect(x.job.if ?? '').toContain(SUCCESS);
    }
    expect(readers.map(key).sort()).toEqual(
      [...allowed, ...Object.entries(MOVED).map(([f, id]) => `${f}#${id}`)].sort(),
    );
  });

  it('no guard job reads a secret, binds an environment or touches flyctl', () => {
    for (const x of jobs.filter((j) => j.id === GUARD_ID)) {
      expect(JSON.stringify(x.job)).not.toMatch(/secrets\.|flyctl|FLY_API_TOKEN/);
      expect(x.job.environment).toBeUndefined();
    }
  });
});
