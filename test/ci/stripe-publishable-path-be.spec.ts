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
import { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';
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

/**
 * The secret part of each fake value: letters and digits only, the only characters the server
 * accepts after a Stripe key's prefix (fix round 1: the old canaries held a hyphen, which the
 * server refuses). Every 3 characters in a row hold an upper-case letter, a lower-case letter and
 * a digit, and no two tails share a 4-character window. This harness prints only fixed English
 * text, UPPER_SNAKE names, step names and "0000" digests, none of which holds such a run, so a
 * 4-character window of a tail cannot occur in its output by chance: a window found there is a
 * printed part of a key (fix round 1, LO C2 and LS C2; "the fake values" test below checks this).
 */
const TAIL = {
  pkTest: 'Pt4Qz8Xk2Vw6Jr9',
  pkLive: 'Pl5Wy3Nh7Cz2Mq8',
  skTest: 'St6Rv2Kj9Xm4Hw7',
  skLive: 'Sl7Gq4Zt8Bn3Yv5',
  rkLive: 'Rl8Jx5Wm2Qp9Tc6',
  rkTest: 'Rt9Hz6Vk3Lw7Ng4',
  webhook: 'Wh2Ky7Pq4Xr8Zm5',
  sentry: 'Se3Vn8Jt5Qw2Kx9',
} as const;
const TAILS: readonly string[] = Object.values(TAIL);
/** Fake values: each prefix is real, the rest is a tail that must never be printed, whole or in part. */
const PK_TEST = `pk_test_${TAIL.pkTest}`;
const PK_LIVE = `pk_live_${TAIL.pkLive}`;
const SK_TEST = `sk_test_${TAIL.skTest}`;
const SK_LIVE = `sk_live_${TAIL.skLive}`;
const RK_LIVE = `rk_live_${TAIL.rkLive}`;
const RK_TEST = `rk_test_${TAIL.rkTest}`;
const WEBHOOK = `whsec_${TAIL.webhook}`;
const SENTRY = `https://${TAIL.sentry}.ingest.sentry.example/1`;
const KEYS = [PK_TEST, PK_LIVE, SK_TEST, SK_LIVE, RK_LIVE, RK_TEST, WEBHOOK, SENTRY];
/** The window for this harness: mLO5 printed the last 4 characters of each key. */
const KEY_WINDOW = 4;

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

/** The two store links as the owner set them on launch day: on Fly before every run of the workflow. */
const STORE_LISTINGS: Record<string, string> = {
  APP_STORE_URL: 'https://apps.apple.com/us/app/the-growth-project/id6765847915',
  PLAY_STORE_URL: 'https://play.google.com/store/apps/details?id=com.growthproject.app',
};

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
  fs.writeFileSync(path.join(dir, 'fly.json'), JSON.stringify(STORE_LISTINGS));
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
    // As GitHub runs a step that names no shell: bash -e, without pipefail.
    const r = spawnSync('bash', ['-e', script], {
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

/**
 * Nothing printed holds any part of a key: no canary in any form (also split across lines), no
 * 4-character window of any tail, and no Stripe key prefix.
 */
function expectNothingPrinted(out: string, values: readonly string[]): void {
  expect(
    leaksIn(out, [...KEYS, ...values, 'leakcanary'], { parts: TAILS, window: KEY_WINDOW }),
  ).toEqual([]);
  expect(out).not.toMatch(/\b(pk|sk|rk)_(test|live)/);
  expect(out).not.toMatch(/whsec_/);
}

/** The one ::error:: line of the check step; it blames the named key(s) and says nothing was written. */
function expectOneError(out: string, blamed: readonly string[], parts: readonly string[]): void {
  const errors = out.split('\n').filter((l) => l.startsWith('::error::'));
  expect(errors).toHaveLength(1);
  // The error starts with the key it blames (an empty key: the missing-secrets list names it).
  const subject = errors[0].replace(
    /^::error::Missing required GitHub Actions secrets: /,
    '::error::',
  );
  expect([
    errors[0],
    /^ |^\. /.test(subject.slice(`::error::${blamed[0]}`.length)) &&
      subject.startsWith(`::error::${blamed[0]}`),
  ]).toEqual([errors[0], true]);
  for (const part of [
    ...blamed,
    ...parts,
    'Nothing was written to Fly',
    'Fix: ',
    'production-secrets',
  ])
    expect([part, errors[0].includes(part)]).toEqual([part, true]);
  // A key the error does not blame is not named as the culprit.
  for (const other of [NAME, 'STRIPE_SECRET_KEY'].filter((n) => !blamed.includes(n)))
    expect([other, subject.startsWith(`::error::${other} `)]).toEqual([other, false]);
}

describe('Q2 the mode check: both Stripe keys from one mode, or nothing is written', () => {
  it.each<[string, string, string]>([
    ['test with test', PK_TEST, SK_TEST],
    ['live with live', PK_LIVE, SK_LIVE],
  ])('%s passes, and one flyctl call writes both keys together', (_label, pk, sk) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(true);
    const sets = run.calls.filter((c) => c.startsWith('secrets set '));
    expect(sets).toHaveLength(1);
    expect(sets[0].split(' ')).toEqual(expect.arrayContaining([NAME, 'STRIPE_SECRET_KEY']));
    expect([run.fly[NAME], run.fly.STRIPE_SECRET_KEY]).toEqual([pk, sk]);
    expect(run.steps.find((x) => x.name === NAMES)?.status).toBe(0);
    expectNothingPrinted(run.out, [pk, sk]);
  });

  it.each<[string, string, string]>([
    ['a test publishable key with a live secret key', PK_TEST, SK_LIVE],
    ['a live publishable key with a test secret key', PK_LIVE, SK_TEST],
  ])('%s stops the run before any flyctl call: "different Stripe modes"', (_label, pk, sk) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(false);
    expect(run.calls).toEqual([]);
    const check = run.steps.find((x) => x.name === CHECK);
    expect(check?.status).toBe(1);
    expectOneError(check?.out ?? '', [NAME, 'STRIPE_SECRET_KEY'], ['different Stripe modes']);
    expect(run.steps.find((x) => x.name === PUSH)?.ran).toBe(false);
    expectNothingPrinted(run.out, [pk, sk]);
  });

  // Fix round 1 (LS-1313 B1, LO C1): a restricted key is no longer a pass case. The server's
  // requireSecret refuses it, which turns Connect off and fails every card sheet.
  it.each<[string, string, string, string]>([
    ['a live restricted key in the secret key slot', PK_LIVE, RK_LIVE, 'STRIPE_SECRET_KEY'],
    ['a test restricted key in the secret key slot', PK_TEST, RK_TEST, 'STRIPE_SECRET_KEY'],
    ['a test restricted key with a live publishable key', PK_LIVE, RK_TEST, 'STRIPE_SECRET_KEY'],
    ['a secret key in the publishable slot', SK_TEST, SK_TEST, NAME],
    ['a live secret key in the publishable slot', SK_LIVE, SK_LIVE, NAME],
    ['a restricted key in the publishable slot', RK_LIVE, SK_LIVE, NAME],
    ['a publishable key with a line break after it', `${PK_LIVE}\n`, SK_LIVE, NAME],
    ['two publishable keys on two lines', `${PK_LIVE}\n${PK_TEST}`, SK_LIVE, NAME],
    ['a publishable key with a space before it', ` ${PK_LIVE}`, SK_LIVE, NAME],
    ['a publishable key in the secret key slot', PK_LIVE, PK_LIVE, 'STRIPE_SECRET_KEY'],
  ])('%s stops the run before any flyctl call', (_label, pk, sk, blamed) => {
    const run = runSecretsSet(secretsFor(pk, sk));
    expect(run.ok).toBe(false);
    expect(run.calls).toEqual([]);
    const check = run.steps.find((x) => x.name === CHECK);
    expect(check?.status).toBe(1);
    expectOneError(check?.out ?? '', [blamed], []);
    expect(run.steps.find((x) => x.name === PUSH)?.ran).toBe(false);
    expectNothingPrinted(
      run.out,
      [pk, sk].flatMap((v) => v.split('\n')).filter((v) => v.trim() !== ''),
    );
  });

  it('an empty publishable key stops the run before any flyctl call', () => {
    const run = runSecretsSet(secretsFor('', SK_LIVE));
    expect(run.ok).toBe(false);
    expect(run.calls).toEqual([]);
    const check = run.steps.find((x) => x.name === CHECK);
    expect(check?.out).toContain(`::error::Missing required GitHub Actions secrets: ${NAME}`);
    expect(run.steps.find((x) => x.name === PUSH)?.ran).toBe(false);
    expectNothingPrinted(run.out, [SK_LIVE]);
  });

  it('every error the check step prints has a Fix: that names production-secrets', () => {
    for (const [pk, sk] of [
      [PK_TEST, SK_LIVE],
      [SK_TEST, SK_TEST],
      [`${PK_LIVE}\n`, SK_LIVE],
      [`${PK_LIVE}\u00a0`, SK_LIVE],
      [PK_LIVE, PK_LIVE],
      [PK_LIVE, RK_LIVE],
      [PK_LIVE, `${SK_LIVE}\n`],
      ['', SK_LIVE],
    ]) {
      const out = runSecretsSet(secretsFor(pk, sk)).steps.find((x) => x.name === CHECK)?.out ?? '';
      const errors = out.split('\n').filter((l) => l.startsWith('::error::'));
      expect(errors).toHaveLength(1);
      for (const line of errors)
        expect([line, line.includes('Fix: '), line.includes('production-secrets')]).toEqual([
          line,
          true,
          true,
        ]);
    }
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, B1 (LS-1313 B1, LO C1): one case table, run through the server's real
// requireSecret and the job's real check step. They must agree on every case: the gate that
// guards the live switch never approves a STRIPE_SECRET_KEY the server refuses, and never
// refuses one it accepts.
// ---------------------------------------------------------------------------

/**
 * Runs the real check step of fly-secrets-set.yml, read from the workflow file, the way GitHub
 * runs a step with no shell: (bash -e), in the runner's locale (C.UTF-8) and in the C locale.
 */
function runCheckStep(
  pk: string,
  sk: string,
  locale: string,
): { status: number | null; out: string } {
  const run = stepNamed(CHECK).run;
  if (!run) throw new Error(`fly-secrets-set.yml step "${CHECK}" has no run:`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-secrets-check-'));
  try {
    const script = path.join(dir, 'check.sh');
    fs.writeFileSync(script, run);
    const r = spawnSync('bash', ['-e', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        LC_ALL: locale,
        STRIPE_SECRET_KEY: sk,
        STRIPE_PUBLISHABLE_KEY: pk,
        STRIPE_WEBHOOK_SECRET: WEBHOOK,
        SENTRY_DSN: SENTRY,
      },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The server's answer: StripeConnectApiService.requireSecret, which every Connect call and card sheet runs. */
function serverAcceptsSecret(sk: string): boolean {
  const before = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = sk;
  try {
    new StripeConnectApiService().requireSecret();
    return true;
  } catch {
    return false;
  } finally {
    if (before === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = before;
  }
}

const NBSP = '\u00a0';
const LOCALES = ['C.UTF-8', 'C'];
const half = (v: string): [string, string] => [v.slice(0, 12), v.slice(12)];

/**
 * The shared table: [label, STRIPE_SECRET_KEY, the mode of the publishable key it is paired with,
 * whether the server accepts it]. The last column is checked against the server first, so the
 * table cannot drift from requireSecret.
 */
const SECRET_KEY_CASES: Array<[string, string, 'test' | 'live', boolean]> = [
  ['a test secret key', SK_TEST, 'test', true],
  ['a live secret key', SK_LIVE, 'live', true],
  ['a live secret key with a one-character tail', 'sk_live_Z', 'live', true],
  ['a live restricted key', RK_LIVE, 'live', false],
  ['a test restricted key', RK_TEST, 'test', false],
  ['a live publishable key', PK_LIVE, 'live', false],
  ['the live secret-key prefix alone', 'sk_live_', 'live', false],
  ['the test secret-key prefix alone', 'sk_test_', 'test', false],
  ['a live secret key with a trailing space', `${SK_LIVE} `, 'live', false],
  ['a live secret key with a trailing tab', `${SK_LIVE}\t`, 'live', false],
  ['a live secret key with a trailing CR', `${SK_LIVE}\r`, 'live', false],
  ['a live secret key with a trailing CRLF', `${SK_LIVE}\r\n`, 'live', false],
  ['a live secret key with a trailing line break', `${SK_LIVE}\n`, 'live', false],
  ['a test secret key with a trailing line break', `${SK_TEST}\n`, 'test', false],
  ['a live secret key with a leading space', ` ${SK_LIVE}`, 'live', false],
  ['a live secret key with a space inside', half(SK_LIVE).join(' '), 'live', false],
  ['a live secret key with a trailing non-breaking space', `${SK_LIVE}${NBSP}`, 'live', false],
  ['a live secret key with a non-breaking space inside', half(SK_LIVE).join(NBSP), 'live', false],
  ['a live secret key with a zero-width space inside', half(SK_LIVE).join('\u200b'), 'live', false],
  ['a live and a test secret key on two lines', `${SK_LIVE}\n${SK_TEST}`, 'live', false],
  ['a test and a live secret key on two lines', `${SK_TEST}\n${SK_LIVE}`, 'test', false],
  ['two live secret keys on two lines (CRLF)', `${SK_LIVE}\r\n${SK_LIVE}`, 'live', false],
  ['a hyphen in the tail', half(SK_LIVE).join('-'), 'live', false],
  ['an underscore in the tail', half(SK_LIVE).join('_'), 'live', false],
  ['a non-ASCII letter in the tail', `${SK_LIVE}\u00e9`, 'live', false],
  ['a glob character in the tail', `${SK_LIVE}*`, 'live', false],
  ['a quoted secret key', `"${SK_LIVE}"`, 'live', false],
  ['an upper-case prefix', `SK_LIVE_${TAIL.skLive}`, 'live', false],
  ['another mode word', `sk_prod_${TAIL.skLive}`, 'live', false],
  ['an empty secret key', '', 'live', false],
];

describe('B1 fix round 1: the check step and the server agree on every STRIPE_SECRET_KEY (one shared table)', () => {
  it('the table is not vacuous: the server accepts some cases and refuses others', () => {
    const verdicts = SECRET_KEY_CASES.map(([, sk]) => serverAcceptsSecret(sk));
    expect([verdicts.filter(Boolean).length, verdicts.filter((v) => !v).length]).toEqual([3, 27]);
  });

  it.each(SECRET_KEY_CASES)(
    '%s: the check step agrees with the server',
    (_label, sk, mode, accepts) => {
      // The server's answer, from the real requireSecret.
      expect(serverAcceptsSecret(sk)).toBe(accepts);
      const pk = mode === 'live' ? PK_LIVE : PK_TEST;
      for (const locale of LOCALES) {
        const r = runCheckStep(pk, sk, locale);
        // The check step passes exactly when the server accepts.
        expect([locale, r.status === 0]).toEqual([locale, accepts]);
        if (!accepts) expectOneError(r.out, ['STRIPE_SECRET_KEY'], []);
        else expect(r.out).not.toContain('::error::');
        expectNothingPrinted(
          r.out,
          sk.split(/\s/).filter((v) => v.length > 0),
        );
      }
    },
  );
});

describe('Fix round 1, LS N2: the publishable slot takes only a publishable key, from the same mode', () => {
  const pkHalf = half(PK_LIVE);
  it.each<[string, string, string, readonly string[]]>([
    ['a trailing non-breaking space', `${PK_LIVE}${NBSP}`, SK_LIVE, [NAME]],
    ['a non-breaking space inside', pkHalf.join(NBSP), SK_LIVE, [NAME]],
    ['a zero-width space inside', pkHalf.join('\u200b'), SK_LIVE, [NAME]],
    ['a trailing tab', `${PK_LIVE}\t`, SK_LIVE, [NAME]],
    ['a trailing CR', `${PK_LIVE}\r`, SK_LIVE, [NAME]],
    ['a hyphen inside', pkHalf.join('-'), SK_LIVE, [NAME]],
    ['an underscore in the tail', pkHalf.join('_'), SK_LIVE, [NAME]],
    ['a non-ASCII letter', `${PK_LIVE}\u00e9`, SK_LIVE, [NAME]],
    ['a quoted publishable key', `"${PK_LIVE}"`, SK_LIVE, [NAME]],
    ['the live publishable prefix alone', 'pk_live_', SK_LIVE, [NAME]],
    [
      'a test publishable key with a live secret key',
      PK_TEST,
      SK_LIVE,
      [NAME, 'STRIPE_SECRET_KEY'],
    ],
    [
      'a live publishable key with a test secret key',
      PK_LIVE,
      SK_TEST,
      [NAME, 'STRIPE_SECRET_KEY'],
    ],
  ])('%s: refused with one error, nothing printed', (_label, pk, sk, blamed) => {
    for (const locale of LOCALES) {
      const r = runCheckStep(pk, sk, locale);
      expect([locale, r.status]).toEqual([locale, 1]);
      expectOneError(r.out, blamed, blamed.length > 1 ? ['different Stripe modes'] : []);
      expectNothingPrinted(
        r.out,
        pk.split(/\s/).filter((v) => v.length > 0),
      );
    }
  });

  it.each<[string, string, string]>([
    ['test', PK_TEST, SK_TEST],
    ['live', PK_LIVE, SK_LIVE],
  ])('a %s publishable key with a secret key of the same mode passes', (_mode, pk, sk) => {
    for (const locale of LOCALES)
      expect([locale, runCheckStep(pk, sk, locale).status]).toEqual([locale, 0]);
  });
});

// ---------------------------------------------------------------------------
// Q3: every writer of every Fly name (b#1311 LS C1)
// ---------------------------------------------------------------------------

/**
 * Workflow files with a Fly secrets write call outside a comment, Env Sync aside: a broad,
 * independent reading (line continuations joined; anything but a pipe or a command separator
 * between the binary and `secrets set` or `secrets import`).
 */
function filesWithWriteCalls(texts: Record<string, string>): string[] {
  return Object.entries(texts)
    .filter(
      ([f, t]) =>
        f !== ENV_SYNC &&
        t
          .split('\n')
          .filter((l) => !/^\s*#/.test(l))
          .join('\n')
          .replace(/\\\n/g, ' ')
          .split('\n')
          .some((l) => /\b(fly|flyctl)\b[^|;&]*\bsecrets\s+(set|import)\b/.test(l)),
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
        'CORS_ORIGINS',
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

  // FLY-SECRETS-STORE-LINES: the owner sets the two store links once, on launch day. A run for a new
  // Stripe or Sentry key wrote both download pages over them again.
  describe("the two store links are the owner's: no workflow writes them", () => {
    const STORE_LINKS = Object.keys(STORE_LISTINGS);
    const writersOf = (t: Record<string, string>): string[] =>
      STORE_LINKS.flatMap((n) => (flyWriters(t, m).get(n) ?? []).map((w) => `${w}: ${n}`));

    it('a run for a new key leaves both as they were', () => {
      const run = runSecretsSet(secretsFor(PK_LIVE, SK_LIVE));
      expect(run.ok).toBe(true);
      expect(run.fly).toMatchObject(STORE_LISTINGS);
    });

    it('neither name is in a Fly write call or in the manifest', () => {
      expect(writersOf(texts)).toEqual([]);
      for (const call of setCalls(stepNamed(PUSH).run ?? ''))
        for (const n of STORE_LINKS) expect(call).not.toContain(n);
    });

    it('the check at the end still asks that both names are on Fly', () => {
      for (const n of STORE_LINKS)
        expect(stepNamed(NAMES).run).toMatch(new RegExp(`^\\s*${n}$`, 'm'));
    });

    it.each(STORE_LINKS)('%s written again by the run is found', (name) => {
      const back = addAfter(texts['fly-secrets-set.yml'], 'flyctl secrets set -a "${APP}" \\', [
        `  ${name}=https://app.trygrowthproject.com/download \\`,
      ]);
      expect(writersOf({ ...texts, 'fly-secrets-set.yml': back })).toEqual([
        `fly-secrets-set.yml: ${name}`,
      ]);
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

  /** A new workflow file whose one step runs this script (each form alone, as LS probed it). */
  const probeWorkflow = (run: string): string =>
    [
      'name: Probe',
      'on: workflow_dispatch',
      'jobs:',
      '  probe:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Write',
      '        run: |',
      ...run.split('\n').map((l) => `          ${l}`),
    ].join('\n');

  it.each<[string, string]>([
    ['two spaces between the words', 'flyctl  secrets  set -a "${APP}" STRIPE_SECRET_KEY="${V}"'],
    ['a tab between the words', 'flyctl\tsecrets\tset -a "${APP}" STRIPE_SECRET_KEY="${V}"'],
    [
      'a flag between flyctl and secrets',
      'flyctl --verbose secrets set -a "${APP}" STRIPE_SECRET_KEY="${V}"',
    ],
    [
      'a flag with a value between flyctl and secrets',
      'flyctl -t "${FLY_API_TOKEN}" secrets set -a "${APP}" STRIPE_SECRET_KEY="${V}"',
    ],
    [
      'a line continuation inside the command',
      'flyctl secrets \\\n  set -a "${APP}" \\\n  STRIPE_SECRET_KEY="${V}"',
    ],
    [
      'a line continuation after flyctl',
      'flyctl \\\n  secrets set -a "${APP}" STRIPE_SECRET_KEY="${V}"',
    ],
    [
      'fly with a flag and two spaces, importing on stdin',
      `printf 'STRIPE_SECRET_KEY=%s\\n' "\${V}" | fly --verbose  secrets import -a "\${APP}"`,
    ],
  ])('fix round 1 (LS C1, LO N1): %s is still a writer', (_label, run) => {
    const mutated = { ...texts, 'fly-probe-writer.yml': probeWorkflow(run) };
    expect(
      Object.keys((parseYaml(mutated['fly-probe-writer.yml']) as { jobs: object }).jobs),
    ).toEqual(['probe']);
    expect(namesWrittenByWorkflows(mutated)['fly-probe-writer.yml']).toEqual(['STRIPE_SECRET_KEY']);
    expect(
      twoWriters(flyWriters(mutated, m))
        .find(([n]) => n === 'STRIPE_SECRET_KEY')?.[1]
        .slice()
        .sort(),
    ).toEqual(['fly-probe-writer.yml', 'fly-secrets-set.yml']);
  });

  it('fix round 1: a comment line or a word that only mentions the command is not a writer', () => {
    for (const run of [
      '# flyctl  secrets set STRIPE_SECRET_KEY="${V}"',
      'echo "flyctl-secrets set STRIPE_SECRET_KEY=x"',
      'flyctl secrets list -a "${APP}" | grep -q STRIPE_SECRET_KEY=',
    ])
      expect([run, namesWrittenByWorkflows({ 'p.yml': probeWorkflow(run) })]).toEqual([run, {}]);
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

describe('Q4 fix round 1 (LO C2, LS C2): the no-leak check also catches a part of a value, and a value split across lines', () => {
  /** What `fold -w <n>` prints: the value in lines of n characters. */
  const fold = (v: string, n: number): string =>
    (v.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? []).join('\n');

  it('the fake values: every 3 characters in a row of a tail hold an upper-case letter, a lower-case letter and a digit, and no two tails share a 4-character window', () => {
    const seen = new Map<string, string>();
    for (const t of TAILS) {
      expect([t, /^[A-Za-z0-9]{12,}$/.test(t)]).toEqual([t, true]);
      for (let i = 0; i + 3 <= t.length; i++) {
        const w = t.slice(i, i + 3);
        expect([w, /[A-Z]/.test(w) && /[a-z]/.test(w) && /[0-9]/.test(w)]).toEqual([w, true]);
      }
      for (let i = 0; i + KEY_WINDOW <= t.length; i++) {
        const w = t.slice(i, i + KEY_WINDOW);
        expect([w, seen.get(w) ?? t]).toEqual([w, t]);
        seen.set(w, t);
      }
    }
  });

  it.each(TAILS.map((t) => [t] as const))('%s: its last 6 characters are a leak', (t) => {
    expect(leaksIn(`ok: key ends in ${t.slice(-6)}.`, [], { parts: [t] }).length).toBeGreaterThan(
      0,
    );
  });

  it.each(TAILS.map((t) => [t] as const))(
    '%s: its last 4 characters are a leak with the 4-character window (mLO5)',
    (t) => {
      const text = `keys end in ${t.slice(-4)} and ****`;
      expect(leaksIn(text, [], { parts: [t], window: 4 }).length).toBeGreaterThan(0);
    },
  );

  it.each(KEYS.map((v) => [v] as const))(
    '%s folded at 12 characters is a leak, whole and in part',
    (v) => {
      const text = `plan line\n${fold(v, 12)}\nnext`;
      // The whole value, split across lines: found with all whitespace removed.
      expect(leaksIn(text, [v]).length).toBeGreaterThan(0);
      // Any piece of it: a window of its tail.
      expect(leaksIn(text, [], { parts: TAILS }).length).toBeGreaterThan(0);
    },
  );

  it.each<[string, (v: string) => string]>([
    ['hex folded at 16', (v) => fold(Buffer.from(v).toString('hex'), 16)],
    ['base64 folded at 8', (v) => fold(Buffer.from(v).toString('base64'), 8)],
    ['split by a CRLF', (v) => `${v.slice(0, 5)}\r\n${v.slice(5)}`],
    ['split by a tab and spaces', (v) => `${v.slice(0, 7)}\t  ${v.slice(7)}`],
  ])('a whole canary %s is a leak', (_form, split) => {
    for (const c of ['leakcanary', PK_LIVE, SK_LIVE])
      expect([c, leaksIn(`x\n${split(c)}\ny`, [c]).length > 0]).toEqual([c, true]);
  });

  it('a clean log is not a leak, and a run shorter than the window is not a part', () => {
    const clean =
      'App target allowed.\nOperator confirmed.\nNAME \u2502 DIGEST \u2502 STATUS\nSTRIPE_SECRET_KEY \u2502 0000 \u2502 Deployed\n';
    expect(leaksIn(clean, KEYS, { parts: TAILS, window: KEY_WINDOW })).toEqual([]);
    for (const t of TAILS) {
      expect(leaksIn(`x ${t.slice(-5)} y`, [], { parts: [t] })).toEqual([]);
      expect(leaksIn(`x ${t.slice(-3)} y`, [], { parts: [t], window: 4 })).toEqual([]);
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

// ---------------------------------------------------------------------------
// Fix round 1 (d): the runbook's steps for the two Stripe keys and the Connect secret
// (LO C3, C4, N2, N3, N4; LS C3). Pins meaning: links, who acts, what stops, what is not said.
// ---------------------------------------------------------------------------

describe('fix round 1 (d): the runbook steps for the Stripe keys and the Connect secret', () => {
  const doc = read('docs/runbooks/launch-flags.md');
  const section = (start: string, end: string): string => {
    const a = doc.indexOf(start);
    const b = doc.indexOf(end, a + 1);
    if (a < 0 || b < 0)
      throw new Error(`launch-flags.md has no section "${start}" before "${end}"`);
    return doc.slice(a, b);
  };
  const keys = section('**Stripe API keys:', '## Notes and limits');
  const connect = section('**Stripe Connect signing secret:', '**Stripe API keys:');
  /** The numbered steps of a section, by number. */
  const steps = (text: string): Map<number, string> =>
    new Map(
      [...text.matchAll(/^(\d+)\. (.*)$/gm)].map((x): [number, string] => [Number(x[1]), x[2]]),
    );
  const sentences = (text: string): string[] => text.split(/(?<=[.:])\s+/);

  it("LO C3: the owner's step links Stripe's API keys page in test mode and in live mode, and the settings page", () => {
    const owner = steps(keys).get(1) ?? '';
    expect(owner).toMatch(/^The owner /);
    expect(owner).toContain('https://dashboard.stripe.com/test/apikeys');
    expect(owner).toMatch(/https:\/\/dashboard\.stripe\.com\/apikeys\b/);
    expect(owner).toContain(SETTINGS);
  });

  it('LO C3: it says how the mode is checked: if the modes differ, the run stops, its error names both keys and nothing is written', () => {
    const said = sentences(keys).filter(
      (x) =>
        /\bdiffer/i.test(x) &&
        /\bmodes?\b/i.test(x) &&
        /\bstops\b/i.test(x) &&
        /\bboth keys\b/i.test(x) &&
        /\bnothing\b[^.]*\bwritten\b|\bwrites nothing\b/i.test(x),
    );
    expect(said.length).toBeGreaterThan(0);
  });

  it('LO N2: the publishable key comes from the same Stripe account and mode as the secret key', () => {
    expect(steps(keys).get(1)).toMatch(/\bsame Stripe account and mode\b/i);
  });

  it('LO N3: step 2 names the urgent rotation case and the one save that clears it', () => {
    const two = steps(keys).get(2) ?? '';
    expect(two).toMatch(/\bFly Secrets Set\b/);
    expect(two).toMatch(/\burgent\b[^.]*\brotation\b/i);
    expect(two).toMatch(/\bone save\b/i);
  });

  it('LO C4, LS C3: step 3 gives no second live-switch order; it points in plain text to the one order in docs/stripe-setup.md', () => {
    const three = steps(keys).get(3) ?? '';
    expect(three).toContain('docs/stripe-setup.md');
    expect(three).toContain('"The live switch (test mode to live mode)"');
    // A pointer, not a link that a link check could fail on before that section merges.
    expect(three).not.toMatch(/\]\(|<https?:/);
    // No order of its own: no run, no workflow input, no other workflow.
    expect(keys).not.toMatch(/deploy_staged|confirm=SET|Fly Env Sync|Fly Deploy/);
  });

  it('LO C4, LS C3: no step asks for a test event in live mode', () => {
    expect(doc).not.toMatch(/\blive test event\b/i);
    expect(keys).not.toMatch(/\btest event\b/i);
  });

  it('LO N4: Connect step 4: the operator starts Fly Deploy after the database backup, and the owner approves the run', () => {
    const four = steps(connect).get(4) ?? '';
    expect(four).toMatch(/\bThe operator starts\b[^.]*\bFly Deploy\b/);
    expect(four).toMatch(/\bafter the database backup\b/i);
    expect(four).toMatch(/\bthe owner approves\b/i);
  });

  it('every owner step: a direct link and clicks only, no terminal, never Reveal on a signing secret', () => {
    const owner = [...steps(keys), ...steps(connect)].filter(([, x]) => /^The owner\b/.test(x));
    expect(owner.length).toBeGreaterThanOrEqual(2);
    for (const [n, x] of owner) {
      expect([n, /https:\/\//.test(x)]).toEqual([n, true]);
      expect([n, /\bgh |\bflyctl\b|\bopenssl\b|\bterminal\b|\bcommand line\b/i.test(x)]).toEqual([
        n,
        false,
      ]);
      expect([n, /\bReveal\b/.test(x)]).toEqual([n, false]);
    }
  });
});
