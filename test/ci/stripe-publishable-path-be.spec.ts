/**
 * STRIPE-PUBLISHABLE-PATH-BE (T4; #ALM-E130, #ALM-E128 item 23): the house path for
 * STRIPE_PUBLISHABLE_KEY. Production boot requires it and the server hands it to the app and the
 * web checkout, and it must change Stripe mode (test or live) together with STRIPE_SECRET_KEY, or
 * every card sheet breaks. The owner saves it once as the GitHub environment secret in
 * production-secrets; the operator's Fly Secrets Set run (approved by the owner) copies it in the
 * same flyctl call as STRIPE_SECRET_KEY, after a check that both keys are from the same mode.
 *
 * Q1 fly-secrets-set.yml's required check, push call and names check hold STRIPE_PUBLISHABLE_KEY.
 * Q2 the mode check, run with fake values: same mode passes; a mode mismatch, a secret or
 *    restricted key in the publishable slot, a broken value or an empty one stops the run before
 *    any flyctl call, and no output holds any part of either key.
 * Q3 (class) every writer of every Fly name, in every workflow file and in both NAME=value forms;
 *    every Stripe key and signing secret has exactly one writer (b#1311 LS C1).
 * Q4 every no-leak check rejects the base64 and hex forms of each canary (b#1311 LO C2).
 * Q5 the Env Sync plan refuses a STRIPE_CONNECT_WEBHOOK_SECRET that is not one Stripe signing
 *    secret (b#1311 LS C2).
 * Q6 the plan's Fix lines point at the production-secrets environment secret (b#1311 LS C3).
 */

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import { load as parseYaml } from 'js-yaml';
import * as os from 'os';
import * as path from 'path';

import { ENV_RULES } from '../../src/common/env-validation';
import * as fem from '../../scripts/fly-env/fly-env-manifest';
import type { FlyEnvManifest } from '../../scripts/fly-env/fly-env-manifest';
import {
  ENV_SYNC,
  flyWriters,
  MANIFEST_WRITER,
  namesWrittenByWorkflows,
  twoWriters,
  workflowTexts,
} from './fly-writers';
import { leakForms, leaksIn } from './leak-forms';

const ROOT = path.join(__dirname, '..', '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const SECRETS_SET = '.github/workflows/fly-secrets-set.yml';
const NAME = 'STRIPE_PUBLISHABLE_KEY';
const CONNECT = 'STRIPE_CONNECT_WEBHOOK_SECRET';
const SETTINGS =
  'https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments';

const manifest = (): FlyEnvManifest =>
  fem.parseManifestText(read('.github/fly-env-desired-state.json'));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
const job = (): Step[] =>
  (parseYaml(read(SECRETS_SET)) as { jobs: Record<string, { steps: Step[] }> }).jobs[
    'fly-secrets-set'
  ].steps;
const stepNamed = (name: string): Step => {
  const s = job().find((x) => x.name === name);
  if (!s) throw new Error(`fly-secrets-set.yml has no step "${name}"`);
  return s;
};
const CHECK = 'Check required GitHub Actions secrets';
const PUSH = 'Push secrets to Fly';
const NAMES = 'Validate secret names exist on Fly';

/** The text of the one `flyctl secrets set` call in a run: script, with its continuation lines. */
function setCalls(run: string): string[] {
  const lines = run.split('\n');
  const calls: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*flyctl secrets set\b/.test(lines[i])) continue;
    const call = [lines[i]];
    while (/\\\s*$/.test(call[call.length - 1]) && i + 1 < lines.length) call.push(lines[++i]);
    calls.push(call.join('\n'));
  }
  return calls;
}

describe('Q1 Fly Secrets Set copies STRIPE_PUBLISHABLE_KEY with STRIPE_SECRET_KEY, in one call', () => {
  it('the required check reads it from the same-named GitHub secret and fails closed while it is empty', () => {
    const s = stepNamed(CHECK);
    expect(s.env?.[NAME]).toBe(`\${{ secrets.${NAME} }}`);
    expect(s.run).toMatch(
      new RegExp(`\\[ -z "\\$\\{${NAME}\\}" \\]\\s+&& missing\\+=\\("${NAME}"\\)`),
    );
  });

  it('the push step sets it in the same flyctl call as STRIPE_SECRET_KEY, from the same-named GitHub secret', () => {
    const s = stepNamed(PUSH);
    expect(s.env?.[NAME]).toBe(`\${{ secrets.${NAME} }}`);
    const calls = setCalls(s.run ?? '');
    expect(calls).toHaveLength(1);
    for (const pair of [`${NAME}="\${${NAME}}"`, 'STRIPE_SECRET_KEY="${STRIPE_SECRET_KEY}"'])
      expect([pair, calls[0].includes(pair)]).toEqual([pair, true]);
  });

  it('the names check expects it on Fly', () => {
    const run = stepNamed(NAMES).run ?? '';
    const expected = /expected=\(([\s\S]*?)\)/.exec(run)?.[1].split(/\s+/).filter(Boolean) ?? [];
    expect(expected).toEqual(expect.arrayContaining([NAME, 'STRIPE_SECRET_KEY']));
  });

  it('the mode check runs before any flyctl step', () => {
    const steps = job();
    const check = steps.findIndex((x) => x.name === CHECK);
    const firstFly = steps.findIndex(
      (x) => /flyctl/.test(x.run ?? '') || /setup-flyctl/.test(x.uses ?? ''),
    );
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(firstFly);
  });

  it('the hard-coded Stripe price pair is kept byte for byte (pinned by hash; the value is never repeated)', () => {
    const lines = read(SECRETS_SET)
      .split('\n')
      .filter((l) => l.includes('STRIPE_PRICE_ID_FITNESS='));
    expect(lines).toHaveLength(1);
    expect(createHash('sha256').update(lines[0].trim()).digest('hex')).toBe(
      '03424860e529278c0dff390d5c6cfe6be2b9615c5e349ced62b3f204ba920479',
    );
  });

  it('the manifest does not declare it (Fly Secrets Set is its one writer)', () => {
    const m = manifest();
    expect([NAME in m.flags, NAME in m.secrets, NAME in m.gates, NAME in m.excluded]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Q2: the job's real run: scripts with a fake flyctl
// ---------------------------------------------------------------------------

/** Fake values: each prefix is real, the rest is a canary that must never be printed. */
const PK_TEST = 'pk_test_leakcanary-PkTest01';
const PK_LIVE = 'pk_live_leakcanary-PkLive01';
const SK_TEST = 'sk_test_leakcanary-SkTest01';
const SK_LIVE = 'sk_live_leakcanary-SkLive01';
const RK_LIVE = 'rk_live_leakcanary-RkLive01';
const RK_TEST = 'rk_test_leakcanary-RkTest01';
const WEBHOOK = 'whsec_leakcanary-Hook01';
const SENTRY = 'leakcanary-sentry-dsn-01';
const KEYS = [PK_TEST, PK_LIVE, SK_TEST, SK_LIVE, RK_LIVE, RK_TEST, WEBHOOK, SENTRY];

/** flyctl stand-in: records names only (never a value); keeps the values in a state file. */
const FAKE_FLYCTL = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_DIR;
const a = process.argv.slice(2);
const state = path.join(dir, 'fly.json');
const fly = JSON.parse(fs.readFileSync(state, 'utf8'));
const log = (line) => fs.appendFileSync(path.join(dir, 'calls.log'), line + '\\n');
if (a[0] === 'secrets' && a[1] === 'set') {
  const names = [];
  for (const x of a.slice(2)) {
    const m = /^([A-Z][A-Z0-9_]*)=([\\s\\S]*)$/.exec(x);
    if (m) { fly[m[1]] = m[2]; names.push(m[1]); }
  }
  fs.writeFileSync(state, JSON.stringify(fly));
  log('secrets set ' + names.join(' '));
  process.exit(0);
}
if (a[0] === 'secrets' && a[1] === 'list') {
  log('secrets list');
  process.stdout.write('NAME \\u2502 DIGEST \\u2502 STATUS\\n' + Object.keys(fly).map((n) => n + ' \\u2502 0000 \\u2502 Deployed').join('\\n') + '\\n');
  process.exit(0);
}
process.stderr.write('fake flyctl: unexpected call ' + a.slice(0, 2).join(' ') + '\\n');
process.exit(2);
`;

interface SetRun {
  ok: boolean;
  out: string;
  steps: Array<{ name: string; ran: boolean; status: number | null; out: string }>;
  calls: string[];
  fly: Record<string, string>;
}

function runSecretsSet(secrets: Record<string, string>): SetRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-secrets-set-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'flyctl'), FAKE_FLYCTL, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'fly.json'), '{}');
  const inputs: Record<string, string> = { app: 'backend-spring-lake-3890', confirm: 'SET' };
  const all: Record<string, string> = { FLY_API_TOKEN: 'fake-fly-token-not-a-secret', ...secrets };
  const steps: SetRun['steps'] = [];
  let failed = false;
  for (const s of job()) {
    const name = s.name ?? s.uses ?? '(unnamed)';
    if (s.uses || failed) {
      steps.push({ name, ran: false, status: null, out: '' });
      continue;
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.env ?? {})) {
      const sec = /^\$\{\{ secrets\.([A-Z0-9_]+) \}\}$/.exec(v);
      const inp = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(v);
      env[k] = sec ? (all[sec[1]] ?? '') : inp ? (inputs[inp[1]] ?? '') : v;
    }
    const script = path.join(dir, `step-${steps.length}.sh`);
    fs.writeFileSync(script, s.run ?? '');
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: dir,
        FAKE_DIR: dir,
        ...env,
      },
    });
    steps.push({ name, ran: true, status: r.status, out: `${r.stdout}${r.stderr}` });
    if (r.status !== 0) failed = true;
  }
  const callsFile = path.join(dir, 'calls.log');
  const run: SetRun = {
    ok: !failed,
    out: steps.map((x) => x.out).join('\n'),
    steps,
    calls: fs.existsSync(callsFile)
      ? fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean)
      : [],
    fly: JSON.parse(fs.readFileSync(path.join(dir, 'fly.json'), 'utf8')) as Record<string, string>,
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return run;
}

const secretsFor = (pk: string, sk: string): Record<string, string> => ({
  STRIPE_SECRET_KEY: sk,
  STRIPE_PUBLISHABLE_KEY: pk,
  STRIPE_WEBHOOK_SECRET: WEBHOOK,
  SENTRY_DSN: SENTRY,
});

/** Nothing printed holds any part of a key: no canary in any form, and no Stripe key prefix. */
function expectNothingPrinted(run: SetRun, values: readonly string[]): void {
  expect(leaksIn(run.out, [...KEYS, ...values, 'leakcanary'])).toEqual([]);
  expect(run.out).not.toMatch(/\b(pk|sk|rk)_(test|live)/);
  expect(run.out).not.toMatch(/whsec_/);
}

describe('Q2 the mode check: both Stripe keys from one mode, or nothing is written', () => {
  it.each<[string, string, string]>([
    ['test with test', PK_TEST, SK_TEST],
    ['live with live', PK_LIVE, SK_LIVE],
    ['live with a live restricted key', PK_LIVE, RK_LIVE],
    ['test with a test restricted key', PK_TEST, RK_TEST],
  ])('%s passes, and one flyctl call writes both keys together', (_label, pk, sk) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(true);
    const sets = run.calls.filter((c) => c.startsWith('secrets set '));
    expect(sets).toHaveLength(1);
    expect(sets[0].split(' ')).toEqual(expect.arrayContaining([NAME, 'STRIPE_SECRET_KEY']));
    expect([run.fly[NAME], run.fly.STRIPE_SECRET_KEY]).toEqual([pk, sk]);
    expect(run.steps.find((x) => x.name === NAMES)?.status).toBe(0);
    expectNothingPrinted(run, [pk, sk]);
  });

  it.each<[string, string, string]>([
    ['a test publishable key with a live secret key', PK_TEST, SK_LIVE],
    ['a live publishable key with a test secret key', PK_LIVE, SK_TEST],
    ['a live publishable key with a test restricted key', PK_LIVE, RK_TEST],
  ])('%s stops the run before any flyctl call: "different Stripe modes"', (_label, pk, sk) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(false);
    expect(run.calls).toEqual([]);
    const check = run.steps.find((x) => x.name === CHECK);
    expect(check?.status).toBe(1);
    const errors = (check?.out ?? '').split('\n').filter((l) => l.startsWith('::error::'));
    expect(errors).toHaveLength(1);
    for (const part of [
      NAME,
      'STRIPE_SECRET_KEY',
      'different Stripe modes',
      'Nothing was written to Fly',
      'Fix: ',
    ])
      expect([part, errors[0].includes(part)]).toEqual([part, true]);
    expect(run.steps.find((x) => x.name === PUSH)?.ran).toBe(false);
    expectNothingPrinted(run, [pk, sk]);
  });

  it.each<[string, string, string, string]>([
    [
      'a secret key in the publishable slot',
      SK_TEST,
      SK_TEST,
      `${NAME} is not a Stripe publishable key`,
    ],
    [
      'a live secret key in the publishable slot',
      SK_LIVE,
      SK_LIVE,
      `${NAME} is not a Stripe publishable key`,
    ],
    [
      'a restricted key in the publishable slot',
      RK_LIVE,
      SK_LIVE,
      `${NAME} is not a Stripe publishable key`,
    ],
    [
      'a publishable key with a line break after it',
      `${PK_LIVE}\n`,
      SK_LIVE,
      `${NAME} has a space or line break in it`,
    ],
    [
      'two publishable keys on two lines',
      `${PK_LIVE}\n${PK_TEST}`,
      SK_LIVE,
      `${NAME} has a space or line break in it`,
    ],
    [
      'a publishable key with a space before it',
      ` ${PK_LIVE}`,
      SK_LIVE,
      `${NAME} has a space or line break in it`,
    ],
    [
      'a publishable key in the secret key slot',
      PK_LIVE,
      PK_LIVE,
      'STRIPE_SECRET_KEY is not a Stripe secret or restricted key',
    ],
    ['an empty publishable key', '', SK_LIVE, `Missing required GitHub Actions secrets: ${NAME}`],
  ])('%s stops the run before any flyctl call', (_label, pk, sk, message) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(false);
    expect(run.calls).toEqual([]);
    const check = run.steps.find((x) => x.name === CHECK);
    expect(check?.status).toBe(1);
    expect(check?.out).toContain(`::error::${message}`);
    expect(run.steps.find((x) => x.name === PUSH)?.ran).toBe(false);
    expectNothingPrinted(
      run,
      [pk, sk].flatMap((v) => v.split('\n')).filter((v) => v.trim() !== ''),
    );
  });

  it('every error the check step prints has a Fix: that names production-secrets', () => {
    for (const [pk, sk] of [
      [PK_TEST, SK_LIVE],
      [SK_TEST, SK_TEST],
      [`${PK_LIVE}\n`, SK_LIVE],
      [PK_LIVE, PK_LIVE],
      ['', SK_LIVE],
    ]) {
      const out = runSecretsSet(secretsFor(pk, sk)).steps.find((x) => x.name === CHECK)?.out ?? '';
      for (const line of out.split('\n').filter((l) => l.startsWith('::error::')))
        expect([line, line.includes('Fix: '), line.includes('production-secrets')]).toEqual([
          line,
          true,
          true,
        ]);
    }
  });
});

// ---------------------------------------------------------------------------
// Q3: every writer of every Fly name (b#1311 LS C1)
// ---------------------------------------------------------------------------

/** Workflow files with a Fly secrets write call outside a comment, Env Sync aside. */
function filesWithWriteCalls(texts: Record<string, string>): string[] {
  return Object.entries(texts)
    .filter(
      ([f, t]) =>
        f !== ENV_SYNC &&
        t
          .split('\n')
          .some((l) => !/^\s*#/.test(l) && /\b(fly|flyctl) secrets (set|import)\b/.test(l)),
    )
    .map(([f]) => f)
    .sort();
}

/** ENV_RULES Stripe API keys and signing secrets: the names a wrong or missing value breaks money for. */
const stripeKeyClass = (): string[] =>
  ENV_RULES.map((r) => r.name)
    .filter((n) => /^STRIPE_[A-Z0-9_]*(_KEY|SECRET[A-Z0-9_]*)$/.test(n))
    .sort();

/** Stripe keys and secrets with no standing write path, each with its reason. */
const NO_WRITER: Record<string, string> = {
  STRIPE_WEBHOOK_SECRET_NEXT:
    'Rotation only: set for the rotation window of docs/stripe-setup.md "Webhook secret rotation" and cleared after it.',
};

/** Every src file's text (no specs), read once. */
let srcTexts: Array<[string, string]> | null = null;
/** Every src/**.ts file that reads the name from the environment or the config service. */
function serverReads(name: string): string[] {
  const dir = path.join(ROOT, 'src');
  srcTexts ??= (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f): [string, string] => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);
  const re = new RegExp(
    `(env\\.${name}\\b|env\\[\\s*['"\`]${name}['"\`]\\s*\\]|get(<[^>]*>)?\\(\\s*['"\`]${name}['"\`])`,
  );
  return srcTexts.filter(([, t]) => re.test(t)).map(([f]) => f);
}

/** Insert lines after the one line that ends with `anchor`, keeping that line's indent. */
function addAfter(text: string, anchor: string, lines: string[]): string {
  const all = text.split('\n');
  const at = all.findIndex((l) => l.trimEnd().endsWith(anchor));
  if (at < 0) throw new Error(`no line ends with ${anchor}`);
  const indent = /^\s*/.exec(all[at])?.[0] ?? '';
  all.splice(at + 1, 0, ...lines.map((l) => `${indent}${l}`));
  return all.join('\n');
}

describe('Q3 class: every Fly writer in every workflow file, one writer per name, every Stripe key written once', () => {
  const texts = workflowTexts(ROOT);
  const m = manifest();

  it('the scan finds every workflow that writes Fly secrets, and every name each one writes', () => {
    const found = namesWrittenByWorkflows(texts);
    expect(Object.keys(found).sort()).toEqual(filesWithWriteCalls(texts));
    expect(found).toEqual({
      'fly-apple-signin-set.yml': ['APPLE_SIGNIN_KEY_ID', 'APPLE_SIGNIN_PRIVATE_KEY'],
      'fly-db-secrets-set.yml': ['DATABASE_URL', 'DIRECT_URL'],
      'fly-launch-env-set.yml': [
        'ANDROID_CERT_SHA256_FINGERPRINTS',
        'CHECKOUT_RECOVERY_SECRET',
        'COACH_AI_MAX_ACTUAL_CENTS',
        'COACH_AI_VALUE_MULTIPLIER',
        'GUEST_CHECKOUT_PII_SALT',
        'LANDING_VIEW_HASH_SECRET',
      ],
      'fly-recent-auth-set.yml': ['RECENT_AUTH_SECRET', 'RECENT_AUTH_TTL_MS'],
      'fly-secrets-set.yml': [
        'APP_STORE_URL',
        'CORS_ORIGINS',
        'PLAY_STORE_URL',
        'PUBLIC_INVITE_BASE_URL',
        'PUBLIC_WEB_SIGNUP_URL',
        'SENTRY_DSN',
        'STRIPE_PRICE_ID_FITNESS',
        NAME,
        'STRIPE_SECRET_KEY',
        'STRIPE_WEBHOOK_SECRET',
      ],
    });
  });

  it('no Fly name has two writers (the workflows and the manifest together)', () => {
    expect(twoWriters(flyWriters(texts, m))).toEqual([]);
  });

  it('every Stripe API key and signing secret the server reads has exactly one writer', () => {
    const cls = stripeKeyClass();
    // Not vacuous: the two API keys and the three signing secrets.
    expect(cls).toEqual([
      CONNECT,
      NAME,
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_WEBHOOK_SECRET_NEXT',
    ]);
    for (const n of cls) expect([n, serverReads(n).length > 0]).toEqual([n, true]);
    const writers = flyWriters(texts, m);
    const wrong = cls
      .map((n): [string, string[]] => [n, writers.get(n) ?? []])
      .filter(([n, w]) => (n in NO_WRITER ? w.length !== 0 : w.length !== 1));
    expect(wrong).toEqual([]);
    expect([writers.get(NAME), writers.get('STRIPE_SECRET_KEY')]).toEqual([
      ['fly-secrets-set.yml'],
      ['fly-secrets-set.yml'],
    ]);
    expect(writers.get(CONNECT)).toEqual([MANIFEST_WRITER]);
  });

  it.each<
    [string, string, (t: Record<string, string>) => Record<string, string>, string, string[]]
  >([
    [
      'm7: fly-recent-auth-set.yml also writes the Connect secret (unquoted)',
      'fly-recent-auth-set.yml',
      (t) => ({
        ...t,
        'fly-recent-auth-set.yml': addAfter(
          t['fly-recent-auth-set.yml'].replace(
            'RECENT_AUTH_TTL_MS="${RECENT_AUTH_TTL_MS}"',
            'RECENT_AUTH_TTL_MS="${RECENT_AUTH_TTL_MS}" \\',
          ),
          'RECENT_AUTH_TTL_MS="${RECENT_AUTH_TTL_MS}" \\',
          [`${CONNECT}="\${${CONNECT}}"`],
        ),
      }),
      CONNECT,
      ['fly-env-sync.yml (manifest)', 'fly-recent-auth-set.yml'],
    ],
    [
      'm8q: fly-secrets-set.yml also writes the Connect secret, quoted "NAME=${VALUE}"',
      'fly-secrets-set.yml',
      (t) => ({
        ...t,
        'fly-secrets-set.yml': addAfter(
          t['fly-secrets-set.yml'].replace(
            'SENTRY_DSN="${SENTRY_DSN}"',
            'SENTRY_DSN="${SENTRY_DSN}" \\',
          ),
          'SENTRY_DSN="${SENTRY_DSN}" \\',
          [`"${CONNECT}=\${${CONNECT}}"`],
        ),
      }),
      CONNECT,
      ['fly-env-sync.yml (manifest)', 'fly-secrets-set.yml'],
    ],
    [
      'm8: fly-secrets-set.yml also writes the Connect secret, unquoted',
      'fly-secrets-set.yml',
      (t) => ({
        ...t,
        'fly-secrets-set.yml': addAfter(
          t['fly-secrets-set.yml'].replace(
            'SENTRY_DSN="${SENTRY_DSN}"',
            'SENTRY_DSN="${SENTRY_DSN}" \\',
          ),
          'SENTRY_DSN="${SENTRY_DSN}" \\',
          [`${CONNECT}="\${${CONNECT}}"`],
        ),
      }),
      CONNECT,
      ['fly-env-sync.yml (manifest)', 'fly-secrets-set.yml'],
    ],
    [
      'fly-apple-signin-set.yml also imports the publishable key on stdin',
      'fly-apple-signin-set.yml',
      (t) => ({
        ...t,
        'fly-apple-signin-set.yml': addAfter(
          t['fly-apple-signin-set.yml'],
          `printf 'APPLE_SIGNIN_KEY_ID=%s\\n' "\${APPLE_SIGNIN_KEY_ID}"`,
          [`printf '${NAME}=%s\\n' "\${${NAME}}"`],
        ),
      }),
      NAME,
      ['fly-apple-signin-set.yml', 'fly-secrets-set.yml'],
    ],
    [
      'fly-launch-env-set.yml also sets the secret key from its args array',
      'fly-launch-env-set.yml',
      (t) => ({
        ...t,
        'fly-launch-env-set.yml': addAfter(
          t['fly-launch-env-set.yml'],
          '"GUEST_CHECKOUT_PII_SALT=$V_PII_SALT"',
          ['"STRIPE_SECRET_KEY=$V_STRIPE"'],
        ),
      }),
      'STRIPE_SECRET_KEY',
      ['fly-launch-env-set.yml', 'fly-secrets-set.yml'],
    ],
  ])('%s: the second writer is found', (_label, file, mutate, name, writers) => {
    const mutated = mutate(texts);
    expect(mutated[file]).not.toBe(texts[file]);
    // The mutated workflow is still a workflow (YAML parses, the job still has its steps).
    expect(Object.keys((parseYaml(mutated[file]) as { jobs: object }).jobs).length).toBeGreaterThan(
      0,
    );
    const two = twoWriters(flyWriters(mutated, m));
    expect(
      two
        .find(([n]) => n === name)?.[1]
        .slice()
        .sort(),
    ).toEqual(writers);
  });

  it('a manifest row for the publishable key is a second writer too', () => {
    const withRow: FlyEnvManifest = { ...m, secrets: { ...m.secrets, [NAME]: 'github-secret' } };
    expect(twoWriters(flyWriters(texts, withRow)).find(([n]) => n === NAME)?.[1]).toEqual([
      'fly-secrets-set.yml',
      MANIFEST_WRITER,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Q4: no-leak checks reject encoded canaries (b#1311 LO C2)
// ---------------------------------------------------------------------------

describe('Q4 every no-leak check rejects a canary in base64 and hex, not only as is', () => {
  const canaries = [
    'leakcanary',
    PK_LIVE,
    `whsec_leakcanary-connect-0123456789abcdef`,
    'ab'.repeat(32),
  ];
  const around = (c: string, k: number) => `${'pre'.slice(0, k)}${c}-tail`;
  const cases = canaries.flatMap((c) =>
    [0, 1, 2].flatMap((k) => [
      [c, k, 'base64', Buffer.from(around(c, k)).toString('base64')] as const,
      [c, k, 'base64url', Buffer.from(around(c, k)).toString('base64url')] as const,
      [c, k, 'hex', Buffer.from(around(c, k)).toString('hex')] as const,
      [c, k, 'HEX', Buffer.from(around(c, k)).toString('hex').toUpperCase()] as const,
    ]),
  );

  it.each(cases)('%s after %i bytes, as %s, is a leak', (c, _k, _form, text) => {
    expect(leaksIn(`log line\n${text}\nnext`, [c]).length).toBeGreaterThan(0);
  });

  it('the canary as is is a leak, and a clean log is not', () => {
    for (const c of canaries) expect(leaksIn(`x ${c} y`, [c]).length).toBeGreaterThan(0);
    expect(leaksIn('NAME | secret | github-secret | absent | set', canaries)).toEqual([]);
    for (const c of canaries) expect(leakForms(c)).toContain(c);
  });

  it('no no-leak check in the secret path specs compares the literal only', () => {
    for (const f of [
      'test/ci/fly-env-sync-behavior.spec.ts',
      'test/ci/fly-env-manifest.spec.ts',
      'test/ci/stripe-connect-secret-path-be.spec.ts',
      'test/ci/stripe-publishable-path-be.spec.ts',
    ]) {
      const t = read(f);
      expect([f, /not\.toContain\(\s*(['"`]leakcanary|VALUE\b)/.test(t)]).toEqual([f, false]);
      expect([f, t.includes(['everything', 'includes(s)'].join('.'))]).toEqual([f, false]);
      expect([f, t.includes('leaksIn(')]).toEqual([f, true]);
    }
  });
});

// ---------------------------------------------------------------------------
// Q5 and Q6: the Env Sync plan (b#1311 LS C2 and C3)
// ---------------------------------------------------------------------------

/** Shape-valid sources for every other github-secret row, so only the Connect secret can fail. */
const OTHERS: Record<string, string> = {
  GOOGLE_CLIENT_IDS: 'a.apps.googleusercontent.com,b.apps.googleusercontent.com',
  MWB_AUTOSAVE_LOCK_TOKEN_SECRET: 'ab'.repeat(32),
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_leakcanary-Ab12_Cd34',
  SUPABASE_ANON_KEY: 'sb_publishable_leakcanary-Ef56_Gh78',
  VOICE_KEY_SIGNING_SECRET: 'leakcanary-voice-0123456789abcdef',
  SIGNUP_MARKER_SIGNING_SECRET: 'leakcanary-signup-0123456789abcdef',
  PUBLIC_LISTING_CURSOR_SECRET: 'leakcanary-cursor-0123456789abcdef',
};

/** Production as the manifest asserts it, without the Connect secret (absent on Fly today). */
function planWith(env: Record<string, string | undefined>, m: FlyEnvManifest = manifest()) {
  const sources = fem.sourceChecks(m, env);
  const fly = new Map<string, string>();
  const results: Record<string, string> = {};
  for (const [n, v] of [...Object.entries(m.flags), ...Object.entries(m.secrets)]) {
    if (v === 'unset' || n === CONNECT) continue;
    fly.set(n, 'Deployed');
    results[n] = v === 'present' ? 'present' : 'match';
  }
  results[CONNECT] = 'absent';
  return { sources, p: fem.planChanges(m, fly, { results }, sources) };
}

describe('Q5 the plan refuses a STRIPE_CONNECT_WEBHOOK_SECRET that is not one Stripe signing secret', () => {
  it.each<[string, string]>([
    ['an API key', 'sk_live_leakcanary-ApiKey01'],
    ['a restricted key', 'rk_live_leakcanary-ApiKey01'],
    ['a publishable key', PK_LIVE],
    ['two signing secrets on two lines', 'whsec_leakcanary-One01\nwhsec_leakcanary-Two01'],
    ['a space inside', 'whsec_leakcanary One01'],
    ['the prefix alone', 'whsec_'],
    ['no prefix', 'leakcanary-connect-0123456789abcdef'],
  ])(
    '%s: one error naming the secret and the rule, nothing set, no value shown',
    (_label, value) => {
      const { sources, p } = planWith({ ...OTHERS, [CONNECT]: value });
      expect(sources[CONNECT]).toBe('not-a-stripe-signing-secret');
      expect(p.errors).toEqual([
        expect.stringMatching(
          /^STRIPE_CONNECT_WEBHOOK_SECRET is declared "github-secret" but the GitHub secret fails its shape check \(not-a-stripe-signing-secret\): it must be the signing secret of a Stripe event destination: .*Fix: /,
        ),
      ]);
      expect(p.rows.find((r) => r.name === CONNECT)?.action).toBe('error');
      expect([p.setSecrets, p.setFlags, p.unset]).toEqual([[], [], []]);
      expect(
        leaksIn(JSON.stringify([sources, p]), [
          'leakcanary',
          ...value.split(/\s/).filter((x) => x.length > 6),
        ]),
      ).toEqual([]);
    },
  );

  it.each<[string, string]>([
    ['one signing secret', 'whsec_leakcanary-connect-0123456789abcdef'],
    [
      'with a trailing line break (the server trims)',
      'whsec_leakcanary-connect-0123456789abcdef\n',
    ],
    ['with spaces around it (the server trims)', '  whsec_leakcanary-connect-0123456789abcdef '],
  ])('%s passes and is set', (_label, value) => {
    const { sources, p } = planWith({ ...OTHERS, [CONNECT]: value });
    expect(sources[CONNECT]).toBe('ok');
    expect(p.errors).toEqual([]);
    expect(p.setSecrets).toEqual([CONNECT]);
    expect(leaksIn(JSON.stringify([sources, p]), ['leakcanary'])).toEqual([]);
  });
});

describe('Q6 the plan Fix lines point at the production-secrets environment secret, not a repository secret', () => {
  const ENV_FIX = `in production-secrets (${SETTINGS}, open production-secrets, then "Add environment secret"; not a repository secret)`;

  it('an empty github-secret source', () => {
    const { p } = planWith({ ...OTHERS });
    expect(p.errors).toEqual([
      `${CONNECT} is declared "github-secret" but the GitHub Actions secret ${CONNECT} is empty or not set for this workflow. Fix: save it as the environment secret ${CONNECT} ${ENV_FIX}, or declare it "unset" again in a PR.`,
    ]);
  });

  it('a source that fails its shape check', () => {
    const { p } = planWith({ ...OTHERS, [CONNECT]: 'leakcanary-not-a-signing-secret' });
    expect(p.errors).toHaveLength(1);
    expect(p.errors[0]).toContain(
      `Fix: save the right value as the environment secret ${CONNECT} in production-secrets (${SETTINGS}, open production-secrets, then edit ${CONNECT} under Environment secrets; not a repository secret), then re-run.`,
    );
  });

  it('class: no Fix or runbook line in the Env Sync path says to create a repository secret', () => {
    for (const f of [
      'scripts/fly-env/fly-env-manifest.js',
      '.github/workflows/fly-env-sync.yml',
      'docs/runbooks/launch-flags.md',
    ]) {
      const t = read(f);
      // Every `gh secret set` names the environment.
      const bare = [
        ...t.matchAll(
          /gh secret set (\$\{[^}]+\}|[A-Z][A-Z0-9_]*\b)(?! --env production-secrets)/g,
        ),
      ].map((x) => x[0]);
      expect([f, bare]).toEqual([f, []]);
    }
  });
});
