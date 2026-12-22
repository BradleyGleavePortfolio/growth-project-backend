/**
 * B-FLAGS-2 (T4): BEHAVIOURAL tests for .github/workflows/fly-env-sync.yml,
 * the manifest-driven plan -> apply -> verify path. Instead of matching the
 * YAML text, this spec runs the job's real `run:` scripts in order, the way
 * the GitHub runner does (`bash --noprofile --norc -eo pipefail`, cwd =
 * GITHUB_WORKSPACE), against a stateful fake `flyctl` on PATH:
 *   - `secrets list --json` renders the fake app's secrets (name, digest,
 *     status) the way flyctl does; the human table is never requested;
 *   - `secrets set --stage` / `secrets unset --stage` change the listing only
 *     (status Staged / name gone), like Fly;
 *   - `secrets deploy` copies the listing into the fake machine env (one
 *     rolling restart) and marks every name Deployed;
 *   - `ssh console -C <cmd>` runs <cmd> with the fake machine env, so the real
 *     in-machine check program answers match / differs / absent / present.
 *
 * Central assertions: plan never writes; apply writes exactly the planned
 * names; an apply with nothing to change writes nothing and never restarts;
 * rollback (unset) is proven absent in the machine; preconditions and empty
 * sources fail before any write; every failure has a "Fix:"; no secret value,
 * Fly digest or byte of flyctl's own output ever reaches the log, the job
 * summary or a scratch file (B-624-3, B-633-1/2, C-633-1/2/3).
 * No network, no real flyctl, no credentials.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { load as parseYaml } from 'js-yaml';
import * as os from 'os';
import * as path from 'path';

import { leaksIn } from './leak-forms';

const ROOT = path.join(__dirname, '..', '..');
const WORKFLOW = path.join(ROOT, '.github/workflows/fly-env-sync.yml');
const MANIFEST_REL = '.github/fly-env-desired-state.json';
const APP = 'backend-spring-lake-3890';

// Distinctive sentinels so a leak is unambiguous.
// STRIPE-PUBLISHABLE-PATH-BE fix round 1 (LO C2, LS C2): the secret part of each fake value
// (PART) is a run in which every 3 characters in a row hold an upper-case letter and a digit, and,
// except the lock secret (which must be hex: upper-case hex letters and digits, alternating), a
// lower-case letter. This job prints English text, UPPER_SNAKE names, lower-case hex machine ids,
// fixed digests and numbers, none of which holds such a run, so a 6-character window of a part
// cannot occur in its output by chance: expectNoLeak counts any window it finds as a printed part
// of a value (a value's last 6 characters, a `fold -w 12` piece).
const PART = {
  GOOGLE_CLIENT_IDS: 'Gc3Vx7Qk5Zm9Ht2',
  OLD_VALUE: 'Od4Lw8Rq2Xz6Kj9',
  MWB_AUTOSAVE_LOCK_TOKEN_SECRET: 'A1B2C3D4E5F6'.repeat(6),
  SUPABASE_SERVICE_ROLE_KEY: 'Sb5Tq9Wx3Kv7Nz2',
  SUPABASE_ANON_KEY: 'Pb6Ym2Hr8Jc4Lx9',
  VOICE_KEY_SIGNING_SECRET: 'Vo7Kd3Qw9Zs5Mt2',
  SIGNUP_MARKER_SIGNING_SECRET: 'Su8Np4Xr2Gw6Hb3',
  PUBLIC_LISTING_CURSOR_SECRET: 'Cu9Jh5Tz3Wq7Lk4',
  STRIPE_CONNECT_WEBHOOK_SECRET: 'Cn2Rx6Mv8Qd4Zj7',
} as const;
const PARTS: readonly string[] = Object.values(PART);
const VALUE = `${PART.GOOGLE_CLIENT_IDS}.apps.googleusercontent.com`;
const OLD_VALUE = PART.OLD_VALUE;
const DIGEST = 'leakcanary-digest-1a2b3c4d5e6f7a8b';
const LOCK_SECRET = PART.MWB_AUTOSAVE_LOCK_TOKEN_SECRET;
// Supabase API keys: letters, digits, '_' and '-'.
const SUPABASE_KEYS = {
  SUPABASE_SERVICE_ROLE_KEY: `sb_secret_${PART.SUPABASE_SERVICE_ROLE_KEY}`,
  SUPABASE_ANON_KEY: `sb_publishable_${PART.SUPABASE_ANON_KEY}`,
};
// The three signing secrets the operator generates (owner decisions 39 and 36).
const SIGNING_SECRETS = {
  VOICE_KEY_SIGNING_SECRET: PART.VOICE_KEY_SIGNING_SECRET,
  SIGNUP_MARKER_SIGNING_SECRET: PART.SIGNUP_MARKER_SIGNING_SECRET,
  PUBLIC_LISTING_CURSOR_SECRET: PART.PUBLIC_LISTING_CURSOR_SECRET,
};
// The Stripe Connect signing secret the owner saves in production-secrets (STRIPE-CONNECT-SECRET-PATH-BE),
// shaped like a Stripe signing secret (STRIPE-PUBLISHABLE-PATH-BE Q5 added the shape rule).
const CONNECT_SECRET = {
  STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_${PART.STRIPE_CONNECT_WEBHOOK_SECRET}`,
};
// Fly machine ids (14 hex characters).
const MACHINE_1 = 'e2865013b42d78';
const MACHINE_2 = '148e272a5d7d89';
const MACHINE_3 = '3d8d9e1c2b4a77';

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Workflow {
  jobs: Record<string, { steps: Step[] }>;
}

// By id: since ALM-D11 op 1 the first job is the production-secrets guard.
const steps: Step[] = (parseYaml(fs.readFileSync(WORKFLOW, 'utf8')) as Workflow).jobs[
  'fly-env-sync'
].steps;

const FAKE_FLYCTL = `#!/usr/bin/env node
// Fake flyctl for fly-env-sync-behavior.spec.ts. Logs argv NAMES only.
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const dir = process.env.FAKE_DIR;
const statePath = path.join(dir, 'fly.json');
const machinePath = path.join(dir, 'machine-env.json');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const machine = JSON.parse(fs.readFileSync(machinePath, 'utf8'));
const argv = process.argv.slice(2);
const sub = argv.slice(0, 2).join(' ');
const rest = argv.slice(2);
let app = '';
let stage = false;
let json = false;
let command = null;
let machineId = null;
const pos = [];
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i];
  if (a === '-a' || a === '--app') app = rest[++i];
  else if (a === '--stage') stage = true;
  else if (a === '--json' || a === '-j') json = true;
  else if (a === '-C' || a === '--command') command = rest[++i];
  else if (a === '--machine') machineId = rest[++i];
  else pos.push(a);
}
const log = (line) => fs.appendFileSync(path.join(dir, 'calls.log'), line + '\\n');
const save = () => {
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(machinePath, JSON.stringify(machine));
};
const env = (k, d) => (process.env[k] === undefined ? d : process.env[k]);
const deployed = fs.existsSync(path.join(dir, 'deployed'));
function failWith(kind, values) {
  const err = {
    hostile: () => {
      for (const v of values) {
        process.stderr.write('Error: failed to update app secrets for ' + v + '\\n');
        process.stderr.write('Error: could not parse "' + v + '" (value \\'' + v + '\\')\\n');
        process.stderr.write(v + '\\n');
        process.stdout.write(v + '\\n');
      }
    },
    auth: () => process.stderr.write('Error: unauthorized: token is not valid for app ' + app + '\\n'),
    network: () => process.stderr.write('Error: dial tcp: lookup api.fly.io: no such host\\n'),
    health: () => process.stderr.write('Error: machine 1234abcd failed health checks\\n'),
    raw: () => process.stderr.write('Error: RAWFLYSTDERR-' + sub.replace(' ', '-') + ' upstream said something\\n'),
    empty: () => {},
  }[kind || 'raw'];
  err();
}
if (app !== '${APP}') {
  process.stderr.write('fake flyctl: wrong app\\n');
  process.exit(96);
}
switch (sub) {
  case 'secrets list': {
    log('secrets list json=' + (json ? 1 : 0));
    const rc = Number(deployed ? env('FAKE_LIST_AFTER_RC', '0') : env('FAKE_LIST_RC', '0'));
    if (rc !== 0) {
      failWith(env('FAKE_LIST_ERR', 'raw'), []);
      process.exit(rc);
    }
    if (!json) {
      process.stdout.write('NAME | DIGEST\\n* GOOGLE_CLIENT_IDS | ${DIGEST}\\n');
      break;
    }
    if (env('FAKE_LIST_SHAPE', '') === 'not-array') {
      process.stdout.write(JSON.stringify({ secrets: [] }));
      break;
    }
    const rows = Object.keys(state).map((name) =>
      env('FAKE_NO_STATUS', '') === '1'
        ? { name, digest: '${DIGEST}' }
        : { name, digest: '${DIGEST}', status: state[name].status },
    );
    process.stdout.write(JSON.stringify(rows, null, 4) + '\\n');
    break;
  }
  case 'secrets set': {
    const names = pos.map((p) => p.split('=')[0]);
    log('secrets set stage=' + (stage ? 1 : 0) + ' names=' + names.join(' '));
    if (Number(env('FAKE_SET_RC', '0')) !== 0) {
      failWith(env('FAKE_SET_ERR', 'raw'), pos);
      process.exit(Number(env('FAKE_SET_RC', '0')));
    }
    if (env('FAKE_SET_NOOP', '') !== '1') {
      for (const p of pos) {
        const i = p.indexOf('=');
        state[p.slice(0, i)] = { value: p.slice(i + 1), status: stage ? 'Staged' : 'Deployed' };
        if (!stage) machine[p.slice(0, i)] = p.slice(i + 1);
      }
    }
    save();
    process.stdout.write('RAWFLYSTDOUT-set staged ${DIGEST}\\n');
    break;
  }
  case 'secrets unset': {
    log('secrets unset stage=' + (stage ? 1 : 0) + ' names=' + pos.join(' '));
    if (Number(env('FAKE_UNSET_RC', '0')) !== 0) {
      failWith(env('FAKE_UNSET_ERR', 'raw'), []);
      process.exit(Number(env('FAKE_UNSET_RC', '0')));
    }
    for (const n of pos) {
      delete state[n];
      if (!stage) delete machine[n];
    }
    save();
    break;
  }
  case 'secrets deploy': {
    log('secrets deploy');
    if (Number(env('FAKE_DEPLOY_RC', '0')) !== 0) {
      failWith(env('FAKE_DEPLOY_ERR', 'health'), []);
      process.exit(Number(env('FAKE_DEPLOY_RC', '0')));
    }
    fs.writeFileSync(path.join(dir, 'deployed'), '');
    const stalePath = path.join(dir, 'machine-env-stale.json');
    if (env('FAKE_STALE_MACHINE', '') !== '') {
      if (env('FAKE_STALE_STUCK', '') === '1') {
        if (!fs.existsSync(stalePath))
          fs.writeFileSync(stalePath, JSON.stringify({ ...machine, ...JSON.parse(env('FAKE_STALE_ENV', '{}')) }));
      } else {
        fs.writeFileSync(path.join(dir, 'stale-cleared'), '');
        if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
      }
    }
    if (env('FAKE_DEPLOY_NOOP', '') !== '1') {
      for (const k of Object.keys(machine)) delete machine[k];
      for (const [k, v] of Object.entries(state)) {
        machine[k] = v.value;
        if (env('FAKE_DEPLOY_KEEP_STAGED', '') !== '1') v.status = 'Deployed';
      }
    }
    save();
    process.stdout.write('RAWFLYSTDOUT-deploy Updating machines ${DIGEST}\\n');
    break;
  }
  case 'machines list': {
    log('machines list json=' + (json ? 1 : 0));
    const rc = Number(env('FAKE_MACHINES_RC', '0'));
    if (rc !== 0) {
      failWith(env('FAKE_MACHINES_ERR', 'raw'), Object.values(machine));
      process.exit(rc);
    }
    if (env('FAKE_MACHINES_SHAPE', '') === 'not-array') {
      process.stdout.write(JSON.stringify({ machines: [] }));
      break;
    }
    const list = env('FAKE_MACHINES', '${MACHINE_1}:started')
      .split(',')
      .filter(Boolean)
      .map((e) => {
        const [id, st] = e.split(':');
        return { id, name: 'm-' + id, state: st, region: 'sea', config: { env: { PRIMARY_REGION: 'sea' } } };
      });
    process.stdout.write(JSON.stringify(list, null, 2) + '\\n');
    break;
  }
  case 'ssh console': {
    log('ssh console' + (machineId ? ' machine=' + machineId : ''));
    if (deployed && Number(env('FAKE_SSH_AFTER_FAILS', '0')) > 0) {
      const cf = path.join(dir, 'ssh-after-count');
      const n = fs.existsSync(cf) ? Number(fs.readFileSync(cf, 'utf8')) : 0;
      fs.writeFileSync(cf, String(n + 1));
      if (n < Number(env('FAKE_SSH_AFTER_FAILS', '0'))) {
        failWith('network', []);
        process.exit(1);
      }
    }
    const rc = Number(deployed ? env('FAKE_SSH_AFTER_RC', '0') : env('FAKE_SSH_RC', '0'));
    if (rc !== 0) {
      failWith(env('FAKE_SSH_ERR', 'raw'), Object.values(machine));
      process.exit(rc);
    }
    process.stderr.write('Connecting to fdaa:0:1::2... complete RAWFLYSTDERR-ssh\\n');
    let menv = machine;
    if (machineId && machineId === env('FAKE_STALE_MACHINE', '')) {
      const stalePath = path.join(dir, 'machine-env-stale.json');
      if (fs.existsSync(stalePath)) menv = JSON.parse(fs.readFileSync(stalePath, 'utf8'));
      else if (!fs.existsSync(path.join(dir, 'stale-cleared')))
        menv = { ...machine, ...JSON.parse(env('FAKE_STALE_ENV', '{}')) };
    }
    const r = cp.spawnSync('sh', ['-c', command], {
      env: { PATH: process.env.PATH, ...menv },
      encoding: 'utf8',
    });
    process.stdout.write(r.stdout);
    process.exit(r.status === null ? 1 : r.status);
  }
  default:
    process.stderr.write('fake flyctl: unexpected command: ' + sub + '\\n');
    process.exit(97);
}
`;

interface FlySecret {
  value: string;
  status: 'Deployed' | 'Staged' | 'Partial' | 'Unknown';
}
interface RunOptions {
  mode?: 'plan' | 'apply';
  confirm?: string;
  deployStaged?: boolean;
  app?: string;
  /** Use the checked-in manifest as is (default: the production-today baseline). */
  checkedIn?: boolean;
  /** One-line manifest edits: section.NAME -> value. */
  edits?: Record<string, string>;
  /** Fly's listing (and, for Deployed names, the machine env). */
  fly?: Record<string, FlySecret>;
  /** Extra machine-only env (staged unsets that are still live). */
  machineExtra?: Record<string, string>;
  /** Machine values that differ from the listing's (value drift). */
  machineOverride?: Record<string, string>;
  secrets?: Record<string, string>;
  fakeEnv?: Record<string, string>;
}
interface StepRun {
  name: string;
  ran: boolean;
  status: number | null;
  out: string;
}
interface JobRun {
  steps: StepRun[];
  calls: string[];
  log: string;
  summary: string;
  /** Every scratch file (RUNNER_TEMP) before the cleanup step, name -> content. */
  scratch: Record<string, string>;
  scratchAfter: string[];
  fly: Record<string, FlySecret>;
  machine: Record<string, string>;
  ok: boolean;
}

/** Production today (fly-secrets-list run 36885057965): what the manifest asserts. */
const PROD: Record<string, FlySecret> = {
  DATABASE_URL: { value: OLD_VALUE, status: 'Deployed' },
  GOOGLE_OAUTH_CLIENT_ID: { value: OLD_VALUE, status: 'Deployed' },
  GOOGLE_OAUTH_CLIENT_SECRET: { value: OLD_VALUE, status: 'Deployed' },
  GOOGLE_OAUTH_REDIRECT_URI: { value: OLD_VALUE, status: 'Deployed' },
  // FEATURE_SCOUT_INGEST left this fixture when the manifest adopted it as a managed flag declared
  // unset (b#761): production as the manifest asserts it no longer lists that name.
};
const DEFAULT_SECRETS: Record<string, string> = {
  FLY_API_TOKEN: 'fake-fly-token-not-a-secret',
  GOOGLE_CLIENT_IDS: VALUE,
};

function resolveEnv(
  env: Record<string, string> | undefined,
  secrets: Record<string, string>,
  inputs: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    const s = /^\$\{\{ secrets\.([A-Z0-9_]+) \}\}$/.exec(v);
    const i = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(v);
    if (s) out[k] = secrets[s[1]] ?? '';
    else if (i) out[k] = inputs[i[1]] ?? '';
    else out[k] = v;
  }
  return out;
}

/** Evaluate the step `if:` expressions this workflow uses (and nothing else). */
function wants(cond: string | undefined, inputs: Record<string, string>, failed: boolean): boolean {
  if (cond === undefined) return !failed;
  if (cond === '${{ always() }}') return true;
  if (cond === "${{ inputs.mode == 'apply' }}") return !failed && inputs.mode === 'apply';
  if (cond === "${{ inputs.mode == 'apply' && inputs.deploy_staged }}")
    return !failed && inputs.mode === 'apply' && inputs.deploy_staged === 'true';
  throw new Error(
    `fly-env-sync-behavior.spec.ts cannot evaluate if: ${cond}. Fix: teach wants() this expression.`,
  );
}

/**
 * Production today: every flag unset and no GitHub-sourced secret, so these
 * cases do not depend on which one-line flips the checked-in manifest has.
 */
function baseline(text: string): string {
  const section = (t: string, name: string, fn: (block: string) => string) =>
    t.replace(new RegExp(`^  "${name}": \\{[\\s\\S]*?^  \\},?$`, 'm'), fn);
  let out = section(text, 'flags', (b) => b.replace(/^( {4}"[A-Z0-9_]+": )"[^"]*"/gm, '$1"unset"'));
  out = section(out, 'secrets', (b) =>
    b.replace(/^( {4}"[A-Z0-9_]+": )"github-secret"/gm, '$1"unset"'),
  );
  return out;
}

function applyEdits(text: string, edits: Record<string, string>): string {
  let out = text;
  for (const [key, value] of Object.entries(edits)) {
    const [section, name] = key.split('.');
    const re = new RegExp(`^( {4}"${name}": )"[^"]*"(,?)$`, 'm');
    const block = new RegExp(`^  "${section}": \\{[\\s\\S]*?^  \\},?$`, 'm');
    const m = block.exec(out);
    if (!m || !re.test(m[0])) throw new Error(`no ${key} line in the manifest`);
    out = out.replace(m[0], m[0].replace(re, `$1"${value}"$2`));
  }
  return out;
}

function runJob(o: RunOptions = {}): JobRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-env-sync-'));
  const ws = path.join(dir, 'ws');
  const bin = path.join(dir, 'bin');
  const temp = path.join(dir, 'runner-temp');
  for (const d of [
    bin,
    temp,
    path.join(ws, '.github'),
    path.join(ws, 'scripts/fly-env'),
    path.join(ws, 'src/common'),
  ])
    fs.mkdirSync(d, { recursive: true });
  for (const f of ['scripts/fly-env/fly-env-manifest.js', 'src/common/env-validation.ts'])
    fs.copyFileSync(path.join(ROOT, f), path.join(ws, f));
  fs.writeFileSync(
    path.join(ws, MANIFEST_REL),
    applyEdits(
      o.checkedIn
        ? fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8')
        : baseline(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8')),
      o.edits ?? {},
    ),
  );
  fs.writeFileSync(path.join(bin, 'flyctl'), FAKE_FLYCTL, { mode: 0o755 });
  const fly = o.fly ?? PROD;
  fs.writeFileSync(path.join(dir, 'fly.json'), JSON.stringify(fly));
  const machine: Record<string, string> = {};
  for (const [k, v] of Object.entries(fly)) if (v.status === 'Deployed') machine[k] = v.value;
  Object.assign(machine, o.machineExtra ?? {}, o.machineOverride ?? {});
  fs.writeFileSync(path.join(dir, 'machine-env.json'), JSON.stringify(machine));
  const summaryFile = path.join(dir, 'summary.md');
  const secrets = o.secrets ?? DEFAULT_SECRETS;
  const inputs = {
    app: o.app ?? APP,
    mode: o.mode ?? 'plan',
    confirm: o.confirm ?? (o.mode === 'apply' ? 'SET' : ''),
    deploy_staged: String(o.deployStaged ?? false),
  };
  const results: StepRun[] = [];
  let failed = false;
  let scratch: Record<string, string> = {};
  for (const step of steps) {
    const name = step.name ?? step.uses ?? '(unnamed)';
    if (step.uses) {
      // checkout / setup-node / setup-flyctl: the copied workspace, the test's
      // node and the fake flyctl on PATH stand in for them.
      results.push({ name, ran: false, status: null, out: '' });
      continue;
    }
    if (!wants(step.if, inputs, failed)) {
      results.push({ name, ran: false, status: null, out: '' });
      continue;
    }
    if (step.if === '${{ always() }}') {
      const sd = path.join(temp, 'fly-env-sync');
      scratch = {};
      if (fs.existsSync(sd))
        for (const f of fs.readdirSync(sd)) scratch[f] = fs.readFileSync(path.join(sd, f), 'utf8');
    }
    const script = path.join(dir, `step-${results.length}.sh`);
    fs.writeFileSync(script, step.run ?? '');
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: ws,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: dir,
        FAKE_DIR: dir,
        GITHUB_WORKSPACE: ws,
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: summaryFile,
        // No real waiting between apply-now attempts in tests.
        FLY_ENV_VERIFY_DELAY_SECONDS: '0',
        ...(o.fakeEnv ?? {}),
        ...resolveEnv(step.env, secrets, inputs),
      },
    });
    results.push({ name, ran: true, status: r.status, out: `${r.stdout}${r.stderr}` });
    if (r.status !== 0) failed = true;
  }
  const callsFile = path.join(dir, 'calls.log');
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  const sd = path.join(temp, 'fly-env-sync');
  const run: JobRun = {
    steps: results,
    calls,
    log: results.map((s) => s.out).join('\n'),
    summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, 'utf8') : '',
    scratch,
    scratchAfter: fs.existsSync(sd) ? fs.readdirSync(sd) : [],
    fly: JSON.parse(fs.readFileSync(path.join(dir, 'fly.json'), 'utf8')) as Record<
      string,
      FlySecret
    >,
    machine: JSON.parse(fs.readFileSync(path.join(dir, 'machine-env.json'), 'utf8')) as Record<
      string,
      string
    >,
    ok: !failed,
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return run;
}

const step = (run: JobRun, re: RegExp): StepRun => {
  const s = run.steps.find((x) => re.test(x.name));
  if (!s) throw new Error(`no step matching ${re}`);
  return s;
};
const PLAN = /^Plan \(names, status and actions only\)$/;
const STAGE = /^Stage the planned changes/;
const VERIFY = /^Verify Fly matches the manifest/;
const DEPLOY = /^Apply staged changes now/;
const VALIDATE = /^Validate the desired-state manifest/;
const writes = (run: JobRun): string[] =>
  run.calls.filter((c) => /^secrets (set|unset|deploy)/.test(c));
const planRow = (run: JobRun, name: string): string =>
  step(run, PLAN)
    .out.split('\n')
    .find((l) => l.startsWith(`${name} | `)) ?? '';

/** Every canary these runs feed in: secret values, a Fly digest and flyctl's own output. */
const CANARIES: readonly string[] = [
  VALUE,
  OLD_VALUE,
  DIGEST,
  LOCK_SECRET,
  'leakcanary',
  'RAWFLYSTD',
  ...Object.values(SUPABASE_KEYS),
  ...Object.values(SIGNING_SECRETS),
  ...Object.values(CONNECT_SECRET),
];

/**
 * No secret value, Fly digest or flyctl output anywhere (log, summary, scratch files), in any form,
 * also split across lines, and no 6-character part of any fake value.
 */
function expectNoLeak(run: JobRun, extra: readonly string[] = []): void {
  const everything = [run.log, run.summary, ...Object.values(run.scratch)].join('\n');
  expect(leaksIn(everything, [...CANARIES, ...extra], { parts: PARTS })).toEqual([]);
}

/** Every line printed with ::error:: or ::warning:: carries a Fix: (B-633-2). */
function expectFixOnEveryProblem(run: JobRun): void {
  for (const line of run.log.split('\n').filter((l) => /::(error|warning)::/.test(l)))
    expect([line, /Fix: /.test(line)]).toEqual([line, true]);
}

describe('Q4 STRIPE-PUBLISHABLE-PATH-BE: expectNoLeak rejects every canary as is, in base64 and in hex', () => {
  const quiet = (log: string): JobRun => ({
    steps: [],
    calls: [],
    log,
    summary: '',
    scratch: {},
    scratchAfter: [],
    fly: {},
    machine: {},
    ok: true,
  });
  const forms = (v: string): Array<[string, string]> => [
    ['as is', v],
    ['base64', Buffer.from(`x${v}`).toString('base64')],
    ['base64url', Buffer.from(`xy${v}`).toString('base64url')],
    ['hex', Buffer.from(v).toString('hex')],
    ['HEX', Buffer.from(v).toString('hex').toUpperCase()],
  ];
  it.each(CANARIES.flatMap((c) => forms(c).map(([f, text]) => [c, f, text] as const)))(
    '%s %s in the log fails the check',
    (_c, _form, text) => {
      expect(() => expectNoLeak(quiet(`plan line\n${text}\nnext line`))).toThrow();
    },
  );
  it('a log with no canary in any form passes', () => {
    expect(() => expectNoLeak(quiet('NAME | secret | github-secret | absent'))).not.toThrow();
  });

  // Fix round 1 (LO C2 and mLO15, LS C2 and its fold -w 12 print).
  const fold = (v: string, n: number): string =>
    (v.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? []).join('\n');
  const VALUES: readonly string[] = [
    VALUE,
    OLD_VALUE,
    LOCK_SECRET,
    ...Object.values(SUPABASE_KEYS),
    ...Object.values(SIGNING_SECRETS),
    ...Object.values(CONNECT_SECRET),
  ];
  it('the fake values: every 3 characters in a row of a part hold an upper-case letter and a digit, and a lower-case letter except in the hex lock secret', () => {
    for (const p of PARTS)
      for (let i = 0; i + 3 <= p.length; i++) {
        const w = p.slice(i, i + 3);
        const lower = p === LOCK_SECRET || /[a-z]/.test(w);
        expect([w, /[A-Z]/.test(w) && /[0-9]/.test(w) && lower]).toEqual([w, true]);
      }
    for (const v of VALUES) expect([v, PARTS.some((p) => v.includes(p))]).toEqual([v, true]);
  });
  it.each(PARTS.map((p) => [p] as const))(
    'the last 6 characters of %s in the log fail the check',
    (p) => {
      expect(() => expectNoLeak(quiet(`plan line ends ${p.slice(-6)}\nnext line`))).toThrow();
    },
  );
  it.each(VALUES.map((v) => [v] as const))(
    '%s folded at 12 characters in the log fails the check',
    (v) => {
      expect(() => expectNoLeak(quiet(`plan line\n${fold(v, 12)}\nnext line`))).toThrow();
    },
  );
  it('a canary split across lines fails the check', () => {
    expect(() => expectNoLeak(quiet('plan line leak\ncanary next line'))).toThrow();
    expect(() => expectNoLeak(quiet(`plan line ${fold(DIGEST, 7)} next`))).toThrow();
  });
});

describe('fly-env-sync.yml behaviour (fake flyctl, real run: scripts)', () => {
  it('the toolchain the steps rely on is present (ubuntu-latest ships bash, jq and node)', () => {
    expect(spawnSync('jq', ['--version']).status).toBe(0);
    expect(spawnSync('node', ['--version']).status).toBe(0);
  });

  it('run: blocks never interpolate ${{ }} expressions (inputs reach the shell only via env)', () => {
    for (const s of steps)
      expect([s.name, s.run ?? '']).toEqual([s.name, expect.not.stringContaining('${{')]);
  });

  describe('plan mode (default)', () => {
    it('on production as it is today: every row keeps, nothing is written, the summary has the table', () => {
      const run = runJob();
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([]);
      expect(run.calls).toEqual(['secrets list json=1', 'ssh console']);
      const plan = step(run, PLAN).out;
      expect(plan).toMatch(
        /^Desired state: \.github\/fly-env-desired-state\.json sha256 [0-9a-f]{64}$/m,
      );
      expect(plan).toContain(
        'Plan: 0 to set, 0 to unset, 0 staged earlier and waiting for a deploy',
      );
      expect(plan).toContain(
        'Fly already matches the manifest: apply would write nothing and restart nothing.',
      );
      expect(planRow(run, 'FEATURE_AI_CONSENT_LEDGER_ENABLED')).toBe(
        'FEATURE_AI_CONSENT_LEDGER_ENABLED | flag | unset | absent | absent | keep | absent, as declared',
      );
      expect(planRow(run, 'GOOGLE_OAUTH_CLIENT_SECRET')).toBe(
        'GOOGLE_OAUTH_CLIENT_SECRET | secret | present | Deployed | present | keep | present and deployed; value owned outside this manifest',
      );
      expect(run.summary).toContain('## Fly env sync plan');
      expect(run.summary).toContain('FEATURE_DUNNING_V2 | flag | unset | absent');
      expect(step(run, STAGE).ran).toBe(false);
      expect(step(run, VERIFY).ran).toBe(false);
      expect(step(run, DEPLOY).ran).toBe(false);
      expect(run.scratchAfter).toEqual([]);
      expectNoLeak(run);
    });

    it('the checked-in manifest, as is, plans cleanly against production and writes nothing', () => {
      const run = runJob({
        checkedIn: true,
        secrets: {
          ...DEFAULT_SECRETS,
          MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET,
          ...SUPABASE_KEYS,
          ...SIGNING_SECRETS,
          ...CONNECT_SECRET,
        },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toMatch(/^Plan: \d+ to set, \d+ to unset, /m);
      expectNoLeak(run);
    });

    it('a flip PR shows exactly one set and still writes nothing in plan mode', () => {
      const run = runJob({ edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' } });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([]);
      expect(planRow(run, 'FEATURE_AI_CONSENT_LEDGER_ENABLED')).toBe(
        'FEATURE_AI_CONSENT_LEDGER_ENABLED | flag | true | absent | absent | set | not on Fly',
      );
      expect(step(run, PLAN).out).toContain('Plan: 1 to set, 0 to unset');
    });

    it('C-633-2: a flag already Deployed with the declared value is kept, not re-set', () => {
      const run = runJob({
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fly: { ...PROD, FEATURE_AI_CONSENT_LEDGER_ENABLED: { value: 'true', status: 'Deployed' } },
      });
      expect(planRow(run, 'FEATURE_AI_CONSENT_LEDGER_ENABLED')).toBe(
        'FEATURE_AI_CONSENT_LEDGER_ENABLED | flag | true | Deployed | match | keep | deployed and the machine holds the declared value',
      );
    });

    it('lists secrets staged by other workflows that deploy_staged would also apply', () => {
      const run = runJob({
        fly: { ...PROD, RECENT_AUTH_SECRET: { value: OLD_VALUE, status: 'Staged' } },
      });
      expect(step(run, PLAN).out).toContain(
        'Not managed here but staged on Fly (deploy_staged=true would apply these too): RECENT_AUTH_SECRET.',
      );
      expectNoLeak(run);
    });

    it('rejects deploy_staged=true in plan mode before any flyctl call', () => {
      const run = runJob({ deployStaged: true });
      expect(run.ok).toBe(false);
      expect(run.calls).toEqual([]);
      expect(step(run, /^Confirm operator intent$/).out).toContain(
        'Fix: re-run with -f mode=apply',
      );
    });
  });

  describe('apply mode', () => {
    it('stages exactly the planned flip with --stage, verifies it, and does not deploy by default', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual(['secrets set stage=1 names=FEATURE_AI_CONSENT_LEDGER_ENABLED']);
      expect(run.fly.FEATURE_AI_CONSENT_LEDGER_ENABLED).toEqual({
        value: 'true',
        status: 'Staged',
      });
      expect(run.machine.FEATURE_AI_CONSENT_LEDGER_ENABLED).toBeUndefined();
      expect(step(run, VERIFY).out).toContain(
        'Verified: every managed name is present or absent on Fly exactly as declared.',
      );
      expect(step(run, DEPLOY).ran).toBe(false);
      expectNoLeak(run);
    });

    it('stages a dotted flag value: APPLE_AUDIENCES=com.growthproject.app passes the NAME=value guard (B-APPLE-123)', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.APPLE_AUDIENCES': 'com.growthproject.app' },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual(['secrets set stage=1 names=APPLE_AUDIENCES']);
      expect(run.fly.APPLE_AUDIENCES).toEqual({ value: 'com.growthproject.app', status: 'Staged' });
      expectNoLeak(run);
    });

    it('stages a capability-list flag value: AI_GATEWAY_CAPABILITIES with "_" and "," passes the NAME=value guard (AIB-4)', () => {
      const run = runJob({
        mode: 'apply',
        edits: {
          'flags.AI_GATEWAY_CAPABILITIES': 'draft.create_workout_plan,draft.edit_workout_plan',
        },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual(['secrets set stage=1 names=AI_GATEWAY_CAPABILITIES']);
      expect(run.fly.AI_GATEWAY_CAPABILITIES).toEqual({
        value: 'draft.create_workout_plan,draft.edit_workout_plan',
        status: 'Staged',
      });
      expectNoLeak(run);
    });

    it('deploy_staged=true: one deploy, then the running machine is proven to hold the value', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: {
          'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true',
          'flags.BOOKING_REMINDERS_ENABLED': 'on',
        },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([
        'secrets set stage=1 names=FEATURE_AI_CONSENT_LEDGER_ENABLED BOOKING_REMINDERS_ENABLED',
        'secrets deploy',
      ]);
      expect(run.machine.BOOKING_REMINDERS_ENABLED).toBe('on');
      expect(run.calls.slice(-3)).toEqual([
        'secrets list json=1',
        'machines list json=1',
        `ssh console machine=${MACHINE_1}`,
      ]);
      expect(step(run, DEPLOY).out).toContain(
        `Verified: every managed name is present or absent on Fly exactly as declared, every declared name is Deployed, and all 1 started machine(s) (${MACHINE_1}) hold every declared value and none of the unset names.`,
      );
      expectNoLeak(run);
    });

    it('idempotent: re-applying a manifest Fly already matches writes nothing and never restarts', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fly: { ...PROD, FEATURE_AI_CONSENT_LEDGER_ENABLED: { value: 'true', status: 'Deployed' } },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([]);
      expect(step(run, STAGE).out).toContain('Nothing to stage: Fly already matches the manifest.');
      expect(step(run, DEPLOY).out).toContain(
        'Nothing changed and nothing was waiting, so flyctl secrets deploy was skipped and no machine restarted.',
      );
      // B-637-1: the no-restart path still proves every started machine.
      expect(run.calls).toContain(`ssh console machine=${MACHINE_1}`);
    });

    it('a deployed value that differs in the machine is re-set', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.SIGNUP_ROLE_CHOICE_ENABLED': 'true' },
        fly: { ...PROD, SIGNUP_ROLE_CHOICE_ENABLED: { value: 'false', status: 'Deployed' } },
      });
      expect(planRow(run, 'SIGNUP_ROLE_CHOICE_ENABLED')).toContain('| Deployed | differs | set |');
      expect(writes(run)).toEqual(['secrets set stage=1 names=SIGNUP_ROLE_CHOICE_ENABLED']);
    });

    it('rollback: a name declared unset is unset with --stage, and after deploy it is gone from the machine (C-633-1: one restart)', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        fly: { ...PROD, FEATURE_DUNNING_V2: { value: 'true', status: 'Deployed' } },
      });
      expect(run.ok).toBe(true);
      expect(planRow(run, 'FEATURE_DUNNING_V2')).toBe(
        'FEATURE_DUNNING_V2 | flag | unset | Deployed | present | unset | declared unset; Fly lists it (Deployed)',
      );
      expect(writes(run)).toEqual([
        'secrets unset stage=1 names=FEATURE_DUNNING_V2',
        'secrets deploy',
      ]);
      expect(run.machine.FEATURE_DUNNING_V2).toBeUndefined();
    });

    it('an unset staged earlier but still live in the machine is reported pending and deployed without another write', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        machineExtra: { FEATURE_DUNNING_V2: 'true' },
      });
      expect(planRow(run, 'FEATURE_DUNNING_V2')).toContain(
        '| absent | present | keep | unset is staged on Fly',
      );
      expect(writes(run)).toEqual(['secrets deploy']);
      expect(run.machine.FEATURE_DUNNING_V2).toBeUndefined();
      expect(run.ok).toBe(true);
    });

    // CONNECT-RETURN-URLS-BE: old addresses saved on Fly beside the names production holds today.
    const REFRESH = 'STRIPE_CONNECT_REFRESH_URL';
    const RETURN = 'STRIPE_CONNECT_RETURN_URL';
    const OLD_ADDRESS: FlySecret = { value: OLD_VALUE, status: 'Deployed' };
    const OLD_ADDRESSES = { ...PROD, [REFRESH]: OLD_ADDRESS, [RETURN]: OLD_ADDRESS };
    /** The plan's row lines for every name it would not keep. */
    const moved = (run: JobRun): string[] =>
      step(run, PLAN)
        .out.split('\n')
        .filter((l) => /^[A-Z][A-Z0-9_]* \| (flag|secret) \| /.test(l) && !/ \| keep \| /.test(l));

    it('CONNECT-RETURN-URLS-BE: a plan shows exactly the two old Stripe Connect addresses as unset and writes nothing', () => {
      const run = runJob({ fly: OLD_ADDRESSES });
      expect(run.ok).toBe(true);
      expect(moved(run)).toEqual([
        `${REFRESH} | secret | unset | Deployed | present | unset | declared unset; Fly lists it (Deployed)`,
        `${RETURN} | secret | unset | Deployed | present | unset | declared unset; Fly lists it (Deployed)`,
      ]);
      expect(step(run, PLAN).out).toContain('Plan: 0 to set, 2 to unset, 0 staged earlier');
      expect(writes(run)).toEqual([]);
      expect(run.fly).toEqual(OLD_ADDRESSES);
      expectNoLeak(run);
    });

    it('CONNECT-RETURN-URLS-BE: apply removes both addresses in one restart and touches no other name', () => {
      const run = runJob({ mode: 'apply', deployStaged: true, fly: OLD_ADDRESSES });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([
        `secrets unset stage=1 names=${REFRESH} ${RETURN}`,
        'secrets deploy',
      ]);
      expect(run.fly).toEqual(PROD);
      expect(Object.keys(run.machine).sort()).toEqual(Object.keys(PROD).sort());
      expectNoLeak(run);
    });

    it('CONNECT-RETURN-URLS-BE: an address Fly does not hold is a no-op: one held is the only one unset, none held writes and restarts nothing', () => {
      const one = runJob({ mode: 'apply', fly: { ...PROD, [RETURN]: OLD_ADDRESS } });
      expect(one.ok).toBe(true);
      expect(writes(one)).toEqual([`secrets unset stage=1 names=${RETURN}`]);
      const none = runJob({ mode: 'apply', deployStaged: true });
      expect(none.ok).toBe(true);
      for (const n of [REFRESH, RETURN])
        expect(planRow(none, n)).toBe(
          `${n} | secret | unset | absent | absent | keep | absent, as declared`,
        );
      expect(writes(none)).toEqual([]);
    });

    it('a Staged or Partial managed value is staged again (it cannot be read back), without a restart', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.FEATURE_DUNNING_V2': 'true' },
        fly: { ...PROD, FEATURE_DUNNING_V2: { value: 'true', status: 'Partial' } },
      });
      expect(planRow(run, 'FEATURE_DUNNING_V2')).toContain('| Partial |');
      expect(writes(run)).toEqual(['secrets set stage=1 names=FEATURE_DUNNING_V2']);
    });

    it('copies a github-secret source without printing it; the set call carries the value only in argv', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'secrets.GOOGLE_CLIENT_IDS': 'github-secret' },
      });
      expect(run.ok).toBe(true);
      expect(planRow(run, 'GOOGLE_CLIENT_IDS')).toBe(
        'GOOGLE_CLIENT_IDS | secret | github-secret | absent | absent | set | not on Fly',
      );
      expect(writes(run)).toEqual([
        'secrets set stage=1 names=GOOGLE_CLIENT_IDS',
        'secrets deploy',
      ]);
      expect(run.machine.GOOGLE_CLIENT_IDS).toBe(VALUE);
      expectNoLeak(run);
    });

    it('key switch: stages both Supabase keys over the legacy values and proves them in the machine', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: {
          'secrets.SUPABASE_SERVICE_ROLE_KEY': 'github-secret',
          'secrets.SUPABASE_ANON_KEY': 'github-secret',
        },
        fly: {
          ...PROD,
          SUPABASE_SERVICE_ROLE_KEY: { value: OLD_VALUE, status: 'Deployed' },
          SUPABASE_ANON_KEY: { value: OLD_VALUE, status: 'Deployed' },
        },
        secrets: { ...DEFAULT_SECRETS, ...SUPABASE_KEYS },
      });
      expect(run.ok).toBe(true);
      expect(planRow(run, 'SUPABASE_ANON_KEY')).toMatch(
        /^SUPABASE_ANON_KEY \| secret \| github-secret \| Deployed \| differs \| set \| /,
      );
      expect(writes(run)).toEqual([
        'secrets set stage=1 names=SUPABASE_SERVICE_ROLE_KEY SUPABASE_ANON_KEY',
        'secrets deploy',
      ]);
      expect(run.machine).toMatchObject(SUPABASE_KEYS);
      expectNoLeak(run);
    });

    it('MWB autosave with its lock secret: both staged together', () => {
      const run = runJob({
        mode: 'apply',
        edits: {
          'flags.FEATURE_MWB_AUTOSAVE_UNDO': 'true',
          'secrets.MWB_AUTOSAVE_LOCK_TOKEN_SECRET': 'github-secret',
        },
        secrets: { ...DEFAULT_SECRETS, MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET },
      });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([
        'secrets set stage=1 names=FEATURE_MWB_AUTOSAVE_UNDO MWB_AUTOSAVE_LOCK_TOKEN_SECRET',
      ]);
      expectNoLeak(run);
    });

    it('signing secrets (owner decisions 39 and 36): all three are copied from GitHub in one staged set and proven in the machine', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: {
          'secrets.VOICE_KEY_SIGNING_SECRET': 'github-secret',
          'secrets.SIGNUP_MARKER_SIGNING_SECRET': 'github-secret',
          'secrets.PUBLIC_LISTING_CURSOR_SECRET': 'github-secret',
        },
        secrets: { ...DEFAULT_SECRETS, ...SIGNING_SECRETS },
      });
      expect(run.ok).toBe(true);
      for (const n of Object.keys(SIGNING_SECRETS))
        expect(planRow(run, n)).toBe(
          `${n} | secret | github-secret | absent | absent | set | not on Fly`,
        );
      expect(writes(run)).toEqual([
        'secrets set stage=1 names=VOICE_KEY_SIGNING_SECRET SIGNUP_MARKER_SIGNING_SECRET PUBLIC_LISTING_CURSOR_SECRET',
        'secrets deploy',
      ]);
      expect(run.machine).toMatchObject(SIGNING_SECRETS);
      expectNoLeak(run);
    });
  });

  describe('fails closed with a specific message and a Fix, before any write', () => {
    it('precondition: MWB autosave without its lock secret fails validation with no Fly call at all', () => {
      const run = runJob({ mode: 'apply', edits: { 'flags.FEATURE_MWB_AUTOSAVE_UNDO': 'true' } });
      expect(run.ok).toBe(false);
      expect(run.calls).toEqual([]);
      expect(step(run, VALIDATE).out).toContain('precondition mwb-autosave-needs-lock-secret');
      expect(step(run, VALIDATE).out).toContain('Fix: create the GitHub secret');
      expectFixOnEveryProblem(run);
    });

    it('precondition: a community surface flag without FEATURE_COMMUNITY_API fails validation', () => {
      const run = runJob({ edits: { 'flags.FEATURE_COMMUNITY_POSTS': 'true' } });
      expect(run.ok).toBe(false);
      expect(step(run, VALIDATE).out).toContain('precondition community-subflag-needs-api');
      expectFixOnEveryProblem(run);
    });

    it('a value outside the closed set (BOOKING_REMINDERS_ENABLED=true) fails validation', () => {
      const run = runJob({ edits: { 'flags.BOOKING_REMINDERS_ENABLED': 'true' } });
      expect(run.ok).toBe(false);
      expect(step(run, VALIDATE).out).toContain(
        'flags.BOOKING_REMINDERS_ENABLED is "true", which its code does not read as a distinct value. Fix: use one of "on", "off" or "unset".',
      );
    });

    it('github-secret with an empty GitHub secret fails the plan, nothing written', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'secrets.METRICS_AUTH_TOKEN': 'github-secret' },
      });
      expect(run.ok).toBe(false);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain(
        'METRICS_AUTH_TOKEN is declared "github-secret" but the GitHub Actions secret METRICS_AUTH_TOKEN is empty or not set for this workflow. Fix: ',
      );
      // Q6 STRIPE-PUBLISHABLE-PATH-BE: the Fix names the production-secrets environment secret, not a
      // repository secret (a repository secret is readable by any workflow run without the owner).
      expect(step(run, PLAN).out).toContain(
        'Fix: save it as the environment secret METRICS_AUTH_TOKEN in production-secrets (https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments, open production-secrets, then "Add environment secret"; not a repository secret), or declare it "unset" again in a PR.',
      );
      expect(step(run, PLAN).out).not.toContain('gh secret set METRICS_AUTH_TOKEN');
      expect(step(run, STAGE).ran).toBe(false);
      expectFixOnEveryProblem(run);
    });

    it('the checked-in key switch fails the plan until the SUPABASE_ANON_KEY GitHub secret exists', () => {
      const run = runJob({
        mode: 'apply',
        checkedIn: true,
        secrets: {
          ...DEFAULT_SECRETS,
          MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET,
          SUPABASE_SERVICE_ROLE_KEY: SUPABASE_KEYS.SUPABASE_SERVICE_ROLE_KEY,
          ...SIGNING_SECRETS,
          ...CONNECT_SECRET,
        },
      });
      expect(run.ok).toBe(false);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain(
        'SUPABASE_ANON_KEY is declared "github-secret" but the GitHub Actions secret SUPABASE_ANON_KEY is empty or not set',
      );
      expect(step(run, STAGE).ran).toBe(false);
      expectNoLeak(run);
    });

    it.each(Object.keys(SIGNING_SECRETS))(
      'the checked-in manifest fails the plan until the %s GitHub secret exists, nothing written',
      (name) => {
        const run = runJob({
          mode: 'apply',
          checkedIn: true,
          secrets: {
            ...DEFAULT_SECRETS,
            MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET,
            ...SUPABASE_KEYS,
            ...Object.fromEntries(Object.entries(SIGNING_SECRETS).filter(([n]) => n !== name)),
            ...CONNECT_SECRET,
          },
        });
        expect(run.ok).toBe(false);
        expect(writes(run)).toEqual([]);
        expect(step(run, PLAN).out).toContain(
          `${name} is declared "github-secret" but the GitHub Actions secret ${name} is empty or not set`,
        );
        expect(step(run, STAGE).ran).toBe(false);
        expectNoLeak(run);
      },
    );

    it.each(['', '   '])(
      'P5 STRIPE-CONNECT-SECRET-PATH-BE: the checked-in manifest fails the plan while the STRIPE_CONNECT_WEBHOOK_SECRET GitHub secret is empty (%j), nothing written',
      (empty) => {
        const run = runJob({
          mode: 'apply',
          checkedIn: true,
          secrets: {
            ...DEFAULT_SECRETS,
            MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET,
            ...SUPABASE_KEYS,
            ...SIGNING_SECRETS,
            STRIPE_CONNECT_WEBHOOK_SECRET: empty,
          },
        });
        expect(run.ok).toBe(false);
        expect(writes(run)).toEqual([]);
        expect(step(run, PLAN).out).toContain(
          'STRIPE_CONNECT_WEBHOOK_SECRET is declared "github-secret" but the GitHub Actions secret STRIPE_CONNECT_WEBHOOK_SECRET is empty or not set for this workflow. Fix: ',
        );
        expect(planRow(run, 'STRIPE_CONNECT_WEBHOOK_SECRET')).toBe(
          'STRIPE_CONNECT_WEBHOOK_SECRET | secret | github-secret | absent | not checked | error | GitHub secret empty or not set',
        );
        expect(step(run, STAGE).ran).toBe(false);
        expectFixOnEveryProblem(run);
        expectNoLeak(run);
      },
    );

    it.each([
      ['an API key', 'sk_live_leakcanary-ApiKey01'],
      ['a publishable key', 'pk_live_leakcanary-PubKey01'],
      ['two signing secrets on two lines', 'whsec_leakcanary-One01\nwhsec_leakcanary-Two01'],
    ])(
      'Q5 STRIPE-PUBLISHABLE-PATH-BE: the checked-in manifest fails the plan when the STRIPE_CONNECT_WEBHOOK_SECRET GitHub secret is %s, nothing written',
      (_label, wrong) => {
        const run = runJob({
          mode: 'apply',
          checkedIn: true,
          secrets: {
            ...DEFAULT_SECRETS,
            MWB_AUTOSAVE_LOCK_TOKEN_SECRET: LOCK_SECRET,
            ...SUPABASE_KEYS,
            ...SIGNING_SECRETS,
            STRIPE_CONNECT_WEBHOOK_SECRET: wrong,
          },
        });
        expect(run.ok).toBe(false);
        expect(writes(run)).toEqual([]);
        expect(step(run, PLAN).out).toContain(
          'STRIPE_CONNECT_WEBHOOK_SECRET is declared "github-secret" but the GitHub secret fails its shape check (not-a-stripe-signing-secret): ',
        );
        expect(planRow(run, 'STRIPE_CONNECT_WEBHOOK_SECRET')).toBe(
          'STRIPE_CONNECT_WEBHOOK_SECRET | secret | github-secret | absent | not checked | error | GitHub secret shape check failed (not-a-stripe-signing-secret)',
        );
        expect(step(run, STAGE).ran).toBe(false);
        expectFixOnEveryProblem(run);
        expectNoLeak(run, wrong.split('\n'));
      },
    );

    it('GOOGLE_CLIENT_IDS with an empty entry fails its shape check without printing the value', () => {
      const bad = 'leakcanary-a.apps.googleusercontent.com,,leakcanary-b';
      const run = runJob({
        mode: 'apply',
        edits: { 'secrets.GOOGLE_CLIENT_IDS': 'github-secret' },
        secrets: { ...DEFAULT_SECRETS, GOOGLE_CLIENT_IDS: bad },
      });
      expect(run.ok).toBe(false);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain('fails its shape check (empty-client-id-entry)');
      expectNoLeak(run, [bad]);
    });

    it('a secret declared present that Fly does not list fails the plan', () => {
      const fly = { ...PROD };
      delete (fly as Record<string, FlySecret | undefined>).GOOGLE_OAUTH_REDIRECT_URI;
      const run = runJob({ mode: 'apply', fly });
      expect(run.ok).toBe(false);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain(
        'GOOGLE_OAUTH_REDIRECT_URI is declared "present" (its value is owned outside this manifest) but Fly does not list it. Fix:',
      );
    });

    it.each<[string, RunOptions, string]>([
      [
        'a non-production app',
        { app: 'some-other-app' },
        'Fix: re-run with -f app=backend-spring-lake-3890.',
      ],
      [
        'apply without confirm=SET',
        { mode: 'apply', confirm: 'yes' },
        'Fix: re-run with -f confirm=SET',
      ],
      [
        'an empty FLY_API_TOKEN',
        { secrets: { FLY_API_TOKEN: '' } },
        "Fix: create a deploy token with 'fly tokens create deploy",
      ],
    ])('guards: %s stops before any flyctl call', (_label, o, fix) => {
      const run = runJob(o);
      expect(run.ok).toBe(false);
      expect(run.calls).toEqual([]);
      expect(run.log).toContain(fix);
    });
  });

  describe('flyctl failures: fixed messages only (B-624-3)', () => {
    it('listing failure: exit code, error class and a Fix; no flyctl text; nothing written', () => {
      const run = runJob({ mode: 'apply', fakeEnv: { FAKE_LIST_RC: '1', FAKE_LIST_ERR: 'auth' } });
      expect(run.ok).toBe(false);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain(
        'flyctl secrets list --json failed (exit 1, error class auth) for backend-spring-lake-3890, so nothing could be planned and nothing was changed.',
      );
      expect(run.log).not.toContain('unauthorized');
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it('listing that is not a JSON array fails with its fixed code', () => {
      const run = runJob({ fakeEnv: { FAKE_LIST_SHAPE: 'not-array' } });
      expect(run.ok).toBe(false);
      expect(step(run, PLAN).out).toContain('(ENVSYNC_NOT_ARRAY)');
      expectFixOnEveryProblem(run);
    });

    it('a listing without status (machine data unavailable) reads as Unknown and re-stages declared values', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fly: { ...PROD, FEATURE_AI_CONSENT_LEDGER_ENABLED: { value: 'true', status: 'Deployed' } },
        fakeEnv: { FAKE_NO_STATUS: '1' },
      });
      expect(planRow(run, 'FEATURE_AI_CONSENT_LEDGER_ENABLED')).toContain('| Unknown |');
      expect(writes(run)).toEqual(['secrets set stage=1 names=FEATURE_AI_CONSENT_LEDGER_ENABLED']);
    });

    it('ssh unavailable: a warning with a Fix, values unproven and staged again, hostile ssh output withheld', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fly: { ...PROD, FEATURE_AI_CONSENT_LEDGER_ENABLED: { value: 'true', status: 'Deployed' } },
        fakeEnv: { FAKE_SSH_RC: '1', FAKE_SSH_ERR: 'hostile' },
      });
      expect(run.ok).toBe(true);
      expect(step(run, PLAN).out).toContain(
        '::warning::flyctl ssh console failed (exit 1, error class unclassified), so the in-machine value check did not run',
      );
      expect(planRow(run, 'FEATURE_AI_CONSENT_LEDGER_ENABLED')).toContain(
        '| unavailable | set | deployed, but the in-machine check did not run',
      );
      expect(writes(run)).toEqual(['secrets set stage=1 names=FEATURE_AI_CONSENT_LEDGER_ENABLED']);
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it.each<[string, string]>([
      ['whitespace', 'Kq7wsHEAD Kq7wsMIDDLE\tKq7wsTAIL'],
      ['newline', 'Kq7nlHEAD\nError: Kq7nlTAIL'],
      ['quotes', `"Kq7qtHEAD" 'Kq7qtMIDDLE'`],
      ['= and :', 'Kq7eqHEAD=Kq7eqTAIL:Kq7coTAIL'],
    ])('a hostile flyctl set error with a %s value prints no fragment of it', (_label, hostile) => {
      const run = runJob({
        mode: 'apply',
        edits: { 'secrets.METRICS_AUTH_TOKEN': 'github-secret' },
        secrets: { ...DEFAULT_SECRETS, METRICS_AUTH_TOKEN: hostile },
        fakeEnv: { FAKE_SET_RC: '42', FAKE_SET_ERR: 'hostile' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, STAGE).out).toContain(
        'flyctl secrets set --stage failed (exit 42, error class unclassified) for: METRICS_AUTH_TOKEN.',
      );
      const everything = [run.log, run.summary, ...Object.values(run.scratch)].join('\n');
      for (const f of hostile.split(/[\s"'=:]+/).filter((t) => t.length >= 6))
        expect([f, everything.includes(f)]).toEqual([f, false]);
      expect(step(run, VERIFY).ran).toBe(false);
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it('unset failure: fixed message with a Fix, flyctl text withheld', () => {
      const run = runJob({
        mode: 'apply',
        fly: { ...PROD, FEATURE_DUNNING_V2: { value: 'true', status: 'Deployed' } },
        fakeEnv: { FAKE_UNSET_RC: '1' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, STAGE).out).toContain(
        'flyctl secrets unset --stage failed (exit 1, error class unclassified) for: FEATURE_DUNNING_V2.',
      );
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it('deploy failure: the changes stay staged, with a Fix; flyctl text withheld', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_DEPLOY_RC: '1', FAKE_DEPLOY_ERR: 'raw' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, DEPLOY).out).toContain(
        'flyctl secrets deploy failed (exit 1, error class unclassified) for backend-spring-lake-3890. The changes stay staged',
      );
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });
  });

  describe('apply-now completion fails closed (B-637-1)', () => {
    const SSH_HOSTILE = { FAKE_SSH_ERR: 'hostile' };

    it('Sol regression 1: deploy leaves the ledger Staged and absent in the machine, then ssh fails: the job fails, never "verified"', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: {
          FAKE_DEPLOY_KEEP_STAGED: '1',
          FAKE_DEPLOY_NOOP: '1',
          FAKE_SSH_AFTER_RC: '1',
          ...SSH_HOSTILE,
          FLY_ENV_VERIFY_ATTEMPTS: '2',
        },
      });
      expect(run.ok).toBe(false);
      const out = step(run, DEPLOY).out;
      expect(out).toContain('::error::The running state is not proven after the last check:');
      expect(out).toContain(
        'Fly does not report these names as Deployed yet: FEATURE_AI_CONSENT_LEDGER_ENABLED',
      );
      expect(out).toContain(
        `machine ${MACHINE_1}: the in-machine check did not run (error class unclassified)`,
      );
      expect(out).not.toMatch(/Verified|machine matches/);
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it('Sol regression 2: an unset staged earlier, absent listing, machine still true, ssh fails: it deploys and then fails, never a green no-op', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        machineExtra: { FEATURE_DUNNING_V2: 'true' },
        fakeEnv: {
          FAKE_SSH_RC: '1',
          FAKE_SSH_AFTER_RC: '1',
          ...SSH_HOSTILE,
          FLY_ENV_VERIFY_ATTEMPTS: '2',
        },
      });
      expect(planRow(run, 'FEATURE_DUNNING_V2')).toBe(
        'FEATURE_DUNNING_V2 | flag | unset | absent | unavailable | keep | absent on Fly, but the in-machine check did not run, so an unset staged earlier may still be live (unproven)',
      );
      expect(step(run, PLAN).out).toContain('the running machines are unproven for:');
      expect(writes(run)).toEqual(['secrets deploy']);
      expect(step(run, DEPLOY).out).toContain(
        'the in-machine check before this step did not run, so the running state is unproven',
      );
      // The staged unset reached the machine (the deploy ran), but the job
      // still fails because no running machine could prove it.
      expect(run.machine.FEATURE_DUNNING_V2).toBeUndefined();
      expect(run.ok).toBe(false);
      expect(step(run, DEPLOY).out).toContain(
        `machine ${MACHINE_1}: the in-machine check did not run`,
      );
      expect(step(run, DEPLOY).out).not.toContain('Verified:');
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });

    it('an unproven pre-check with a working post-check: one deploy, then every started machine proves the manifest', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        machineExtra: { FEATURE_DUNNING_V2: 'true' },
        fakeEnv: { FAKE_SSH_RC: '1' },
      });
      expect(writes(run)).toEqual(['secrets deploy']);
      expect(run.ok).toBe(true);
      expect(run.machine.FEATURE_DUNNING_V2).toBeUndefined();
      expect(step(run, DEPLOY).out).toContain(`all 1 started machine(s) (${MACHINE_1})`);
    });

    it('plan and stage-only stay truthful warnings (exit 0) when ssh is unavailable; nothing claims the machine matches', () => {
      const run = runJob({ mode: 'apply', fakeEnv: { FAKE_SSH_RC: '1' } });
      expect(run.ok).toBe(true);
      expect(writes(run)).toEqual([]);
      expect(step(run, PLAN).out).toContain('the running machines are unproven for:');
      expect(run.log).not.toMatch(/machine matches|hold every declared value/);
      expect(step(run, DEPLOY).ran).toBe(false);
    });

    it('bounded retry: a check that fails once and then works is proven on the next attempt', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_SSH_AFTER_FAILS: '1', FLY_ENV_VERIFY_ATTEMPTS: '3' },
      });
      expect(run.ok).toBe(true);
      const out = step(run, DEPLOY).out;
      expect(out).toContain('Attempt 1 of 3: not proven yet');
      expect(out).toContain(`all 1 started machine(s) (${MACHINE_1}) hold every declared value`);
      expect(writes(run).filter((c) => c === 'secrets deploy')).toHaveLength(1);
    });

    it('every started machine is checked: a second machine that missed the deploy fails the job by machine id', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: {
          FAKE_MACHINES: `${MACHINE_1}:started,${MACHINE_2}:started`,
          FAKE_STALE_MACHINE: MACHINE_2,
          FAKE_STALE_STUCK: '1',
          FLY_ENV_VERIFY_ATTEMPTS: '2',
        },
      });
      expect(run.ok).toBe(false);
      expect(run.calls).toContain(`ssh console machine=${MACHINE_1}`);
      expect(run.calls).toContain(`ssh console machine=${MACHINE_2}`);
      expect(step(run, DEPLOY).out).toContain(
        `machine ${MACHINE_2} does not match the manifest for: FEATURE_AI_CONSENT_LEDGER_ENABLED (absent)`,
      );
      expect(step(run, DEPLOY).out).not.toContain(`machine ${MACHINE_1} does not match`);
      expectFixOnEveryProblem(run);
    });

    it('nothing staged but a started machine still holds an old value: the no-restart probe fails, so it deploys and proves', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        fakeEnv: {
          FAKE_MACHINES: `${MACHINE_1}:started,${MACHINE_2}:started`,
          FAKE_STALE_MACHINE: MACHINE_2,
          FAKE_STALE_ENV: JSON.stringify({ FEATURE_DUNNING_V2: 'true' }),
        },
      });
      expect(writes(run)).toEqual(['secrets deploy']);
      expect(step(run, DEPLOY).out).toContain('a started machine does not hold the manifest yet');
      expect(run.ok).toBe(true);
      expect(step(run, DEPLOY).out).toContain(
        `all 2 started machine(s) (${MACHINE_1} ${MACHINE_2})`,
      );
    });

    it('a stopped machine is named in a warning with a Fix, and the success line counts started machines only', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_MACHINES: `${MACHINE_1}:started,${MACHINE_3}:stopped` },
      });
      expect(run.ok).toBe(true);
      expect(run.calls).not.toContain(`ssh console machine=${MACHINE_3}`);
      expect(step(run, DEPLOY).out).toContain(
        `::warning::1 machine(s) are not running (${MACHINE_3}), so they were not checked`,
      );
      expect(step(run, DEPLOY).out).toContain(`all 1 started machine(s) (${MACHINE_1})`);
      expectFixOnEveryProblem(run);
    });

    it.each<[string, Record<string, string>, string]>([
      ['no started machine', { FAKE_MACHINES: `${MACHINE_3}:stopped` }, 'no machine is started'],
      [
        'a machine mid-transition',
        { FAKE_MACHINES: `${MACHINE_1}:started,${MACHINE_2}:replacing` },
        `machine ${MACHINE_2} is replacing, not started`,
      ],
      [
        'machines list fails (hostile output withheld)',
        { FAKE_MACHINES_RC: '1', FAKE_MACHINES_ERR: 'hostile' },
        'flyctl machines list --json did not run cleanly (error class unclassified)',
      ],
      [
        'machines list is not a JSON array',
        { FAKE_MACHINES_SHAPE: 'not-array' },
        'flyctl machines list --json did not run cleanly (error class bad_json)',
      ],
      [
        'a machine entry without a valid id',
        { FAKE_MACHINES: `${MACHINE_1}:started,../x:started` },
        'returned 1 entry without a valid machine id',
      ],
    ])('fails closed: %s', (_label, fakeEnv, reason) => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { ...fakeEnv, FLY_ENV_VERIFY_ATTEMPTS: '1' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, DEPLOY).out).toContain(
        '::error::The running state is not proven after the last check:',
      );
      expect(step(run, DEPLOY).out).toContain(reason);
      expect(step(run, DEPLOY).out).not.toContain('Verified:');
      expectFixOnEveryProblem(run);
      expectNoLeak(run);
    });
  });

  describe('verification is exact (B-633-1: no false green)', () => {
    it('a set that did not stick fails the staged verification by name', () => {
      const run = runJob({
        mode: 'apply',
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_SET_NOOP: '1' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, VERIFY).out).toContain(
        'These names are declared with a value but Fly does not list them: FEATURE_AI_CONSENT_LEDGER_ENABLED. Fix:',
      );
    });

    it('a machine that does not pick up the deploy fails the deployed verification', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_DEPLOY_NOOP: '1', FLY_ENV_VERIFY_ATTEMPTS: '2' },
      });
      expect(run.ok).toBe(false);
      expect(step(run, DEPLOY).out).toContain(
        '::error::The running state is not proven after the last check: Fly does not report these names as Deployed yet: FEATURE_AI_CONSENT_LEDGER_ENABLED;',
      );
      expect(step(run, DEPLOY).out).toContain(
        `machine ${MACHINE_1} does not match the manifest for: FEATURE_AI_CONSENT_LEDGER_ENABLED (absent). Fix:`,
      );
      expect(step(run, DEPLOY).out).not.toContain('Verified:');
      expectFixOnEveryProblem(run);
    });

    it('B-637-1: names still Staged after deploy fail closed after the bounded retry (never a green warning)', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_AI_CONSENT_LEDGER_ENABLED': 'true' },
        fakeEnv: { FAKE_DEPLOY_KEEP_STAGED: '1', FLY_ENV_VERIFY_ATTEMPTS: '3' },
      });
      expect(run.ok).toBe(false);
      const out = step(run, DEPLOY).out;
      expect(out).toContain('Attempt 1 of 3: not proven yet');
      expect(out).toContain('Attempt 2 of 3: not proven yet');
      expect(out).toContain(
        '::error::The running state is not proven after the last check: Fly does not report these names as Deployed yet: FEATURE_AI_CONSENT_LEDGER_ENABLED',
      );
      expect(out).not.toContain('Verified:');
      expect(writes(run).filter((c) => c === 'secrets deploy')).toHaveLength(1);
      expect(run.calls.filter((c) => c === 'machines list json=1')).toHaveLength(3);
      expectFixOnEveryProblem(run);
    });

    it('the human secrets table is never requested; every listing is --json', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_DUNNING_V2': 'true' },
      });
      const lists = run.calls.filter((c) => c.startsWith('secrets list'));
      expect(lists.length).toBe(3);
      expect(new Set(lists)).toEqual(new Set(['secrets list json=1']));
    });

    it('scratch files hold names, statuses and words only, and are removed at the end', () => {
      const run = runJob({
        mode: 'apply',
        deployStaged: true,
        edits: { 'flags.FEATURE_DUNNING_V2': 'true', 'secrets.GOOGLE_CLIENT_IDS': 'github-secret' },
      });
      expect(run.ok).toBe(true);
      expect(Object.keys(run.scratch).sort()).toEqual(
        [
          'changed.txt',
          'compare-names.json',
          'compare.cmd',
          'fly-state-deployed.tsv',
          'fly-state-staged.tsv',
          'fly-state.tsv',
          `machine-after-${MACHINE_1}.json`,
          'machine.json',
          'machines.tsv',
          'pending.txt',
          'set-flags.txt',
          'set-secrets.txt',
          'sources.json',
          'unproven.txt',
          'unset.txt',
        ].sort(),
      );
      expect(run.scratch['set-secrets.txt']).toBe('GOOGLE_CLIENT_IDS\n');
      expect(run.scratch['set-flags.txt']).toBe('FEATURE_DUNNING_V2=true\n');
      expect(run.scratchAfter).toEqual([]);
      expectNoLeak(run);
    });
  });
});
