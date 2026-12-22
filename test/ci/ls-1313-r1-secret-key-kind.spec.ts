/**
 * LS-1313 round 1, B1 (btest): Fly Secrets Set's Stripe mode check lets through STRIPE_SECRET_KEY
 * values that the server's money path refuses, and the push step then writes them to Fly.
 *
 * StripeConnectApiService.requireSecret (src/connect/stripe-connect-api.service.ts) accepts only a
 * test-mode or live-mode secret key with letters and digits after the prefix and nothing around
 * it. Every Connect call goes through it (ConnectModule's boot gate, onboarding, payouts), and so
 * do the ephemeral key and the SetupIntent behind every card sheet (client-billing, checkout and
 * subscription-checkout services). A value it refuses disables Connect at boot and makes every card
 * sheet answer 503, which is the failure the mode check exists to stop.
 *
 * The check in fly-secrets-set.yml accepts a restricted key of either mode (its own Q2 pins two
 * such pass cases), a secret key with a trailing space, carriage return or line break, and a live
 * and a test secret key pasted on two lines (read as live), because only the prefix is matched and
 * only the publishable key is checked for whitespace.
 *
 * Each case first proves that the server refuses (or accepts) the value, then runs the job's real
 * check step, read from the workflow file, the way GitHub runs a step with no shell: key.
 * Key prefixes are built from parts, so no key prefix is written literally here.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { load as parseYaml } from 'js-yaml';
import * as os from 'os';
import * as path from 'path';

import { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';

const ROOT = path.join(__dirname, '..', '..');
const CHECK = 'Check required GitHub Actions secrets';

type Kind = 'pk' | 'sk' | 'rk';
type Mode = 'test' | 'live';
/** A fake Stripe key: the real prefix for its kind and mode, then letters and digits only. */
const key = (kind: Kind, mode: Mode): string =>
  `${kind}_${mode}_` + 'LsProbe0123456789abcdefABCDEF';

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}

/** Runs the real check step of fly-secrets-set.yml with these values; returns its exit status. */
function runCheck(publishable: string, secret: string): number | null {
  const wf = parseYaml(
    fs.readFileSync(path.join(ROOT, '.github/workflows/fly-secrets-set.yml'), 'utf8'),
  ) as { jobs: Record<string, { steps: Step[] }> };
  const step = wf.jobs['fly-secrets-set'].steps.find((s) => s.name === CHECK);
  if (!step?.run) throw new Error(`fly-secrets-set.yml has no step "${CHECK}"`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-1313-r1-'));
  try {
    const script = path.join(dir, 'check.sh');
    fs.writeFileSync(script, step.run);
    const r = spawnSync('bash', ['-e', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        STRIPE_SECRET_KEY: secret,
        STRIPE_PUBLISHABLE_KEY: publishable,
        STRIPE_WEBHOOK_SECRET: 'ls-1313-r1-webhook-signing-secret',
        SENTRY_DSN: 'ls-1313-r1-sentry-dsn',
      },
    });
    return r.status;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether the server's Connect and card sheet path accepts this STRIPE_SECRET_KEY. */
function serverAccepts(secret: string): boolean {
  const before = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = secret;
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

describe('LS-1313 r1 B1: the mode check refuses every STRIPE_SECRET_KEY the server refuses', () => {
  it.each<[string, Mode]>([
    ['a live secret key with a live publishable key', 'live'],
    ['a test secret key with a test publishable key', 'test'],
  ])('control: %s is accepted by the server and passes the check', (_label, mode) => {
    const secret = key('sk', mode);
    expect(serverAccepts(secret)).toBe(true);
    expect(runCheck(key('pk', mode), secret)).toBe(0);
  });

  it.each<[string, Mode, string]>([
    ['a live restricted key', 'live', key('rk', 'live')],
    ['a test restricted key', 'test', key('rk', 'test')],
    ['a live secret key with a trailing line break', 'live', `${key('sk', 'live')}\n`],
    ['a live secret key with a trailing space', 'live', `${key('sk', 'live')} `],
    ['a live secret key with a trailing CRLF', 'live', `${key('sk', 'live')}\r\n`],
    ['a test secret key with a trailing tab', 'test', `${key('sk', 'test')}\t`],
    [
      'a live and a test secret key on two lines',
      'live',
      `${key('sk', 'live')}\n${key('sk', 'test')}`,
    ],
  ])(
    '%s in STRIPE_SECRET_KEY: the server refuses it, so the check must stop the run',
    (_label, mode, secret) => {
      // The server refuses it: Connect is disabled at boot and every card sheet answers 503.
      expect(serverAccepts(secret)).toBe(false);
      // So the run must stop before any flyctl call (the check step fails).
      expect(runCheck(key('pk', mode), secret)).not.toBe(0);
    },
  );
});
