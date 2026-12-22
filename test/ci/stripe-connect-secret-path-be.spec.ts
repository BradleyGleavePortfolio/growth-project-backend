/**
 * STRIPE-CONNECT-SECRET-PATH-BE (T4; #ALM-E130, #ALM-E128 item 23): the house path that puts the Stripe
 * Connect signing secret on the production Fly app. The owner saves it once as the GitHub environment
 * secret STRIPE_CONNECT_WEBHOOK_SECRET in production-secrets (a settings screen); the operator's
 * Fly Env Sync run, approved by the owner, copies it to Fly. Without it the server refuses every
 * Connect event (account.updated, payout.*) with a 400, so it never learns that a coach can be paid.
 *
 * P1 the manifest declares the name "github-secret", with a gate.
 * P2 every fly-env-sync.yml step env block that carries the manifest's github-secret names carries
 *    this one from the same-named GitHub secret.
 * P3 (class) every signing secret the webhook verifier reads has exactly one production write path:
 *    fly-secrets-set.yml or a "github-secret" manifest row (named exceptions carry their reason).
 * P4 no name fly-secrets-set.yml writes is also declared in the manifest (one writer per Fly name).
 * P5 a plan with the GitHub secret empty fails closed with a message naming it (no Fly call).
 */

import { readFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { join } from 'path';

import { ENV_RULES } from '../../src/common/env-validation';
import * as fem from '../../scripts/fly-env/fly-env-manifest';
import type { FlyEnvManifest } from '../../scripts/fly-env/fly-env-manifest';
import { flyWriters, MANIFEST_WRITER, namesWrittenByWorkflows, workflowTexts } from './fly-writers';
import { leaksIn } from './leak-forms';

const ROOT = join(__dirname, '..', '..');
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const MANIFEST = '.github/fly-env-desired-state.json';
const SYNC = '.github/workflows/fly-env-sync.yml';
const SECRETS_SET = '.github/workflows/fly-secrets-set.yml';
const VERIFIER = 'src/billing/stripe-signature.ts';
const NAME = 'STRIPE_CONNECT_WEBHOOK_SECRET';

const manifestText = read(MANIFEST);
const manifest = (): FlyEnvManifest => fem.parseManifestText(manifestText);
const rules = fem.extractEnvRules(read('src/common/env-validation.ts'));
const githubSecrets = (m: FlyEnvManifest): string[] =>
  Object.entries(m.secrets)
    .filter(([, v]) => v === 'github-secret')
    .map(([n]) => n);

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
const syncSteps = (): Step[] =>
  (parseYaml(read(SYNC)) as { jobs: Record<string, { steps: Step[] }> }).jobs['fly-env-sync'].steps;

/** Every name fly-secrets-set.yml writes, from its own text (the shared scan in ./fly-writers). */
function namesWrittenBySecretsSet(): string[] {
  return namesWrittenByWorkflows(workflowTexts(ROOT))[SECRETS_SET.replace(/^.*\//, '')] ?? [];
}

/** Every STRIPE_*SECRET* name the webhook verifier reads from the environment, from its own text. */
function signingSecretsTheVerifierReads(source: string): string[] {
  const names = new Set<string>();
  const re = /\benv(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\])/g;
  for (const m of source.matchAll(re)) {
    const n = m[1] ?? m[2];
    if (/^STRIPE_[A-Z0-9_]*SECRET[A-Z0-9_]*$/.test(n)) names.add(n);
  }
  return [...names].sort();
}

/**
 * Signing secrets the verifier reads that have no standing write path, each with its reason. A new
 * exception needs a reason here and a reviewer's yes; P3 fails for any other signing secret without
 * exactly one path.
 */
const NO_PATH_EXCEPTIONS: Record<string, string> = {
  STRIPE_WEBHOOK_SECRET_NEXT:
    'Rotation only: set for the rotation window of docs/stripe-setup.md "Webhook secret rotation" and cleared after it; unset in steady state, so it has no standing write path.',
};

describe('STRIPE-CONNECT-SECRET-PATH-BE: the Connect signing secret reaches Fly by the house path', () => {
  it('P1 the manifest declares STRIPE_CONNECT_WEBHOOK_SECRET "github-secret", with a gate that says why and when', () => {
    const m = manifest();
    expect([NAME, m.secrets[NAME], NAME in m.flags, NAME in m.excluded]).toEqual([
      NAME,
      'github-secret',
      false,
      false,
    ]);
    const gate = m.gates[NAME] ?? '';
    for (const part of [
      '#ALM-E130',
      'Connected accounts',
      'a 400',
      'Merge only after the owner has saved the GitHub environment secret STRIPE_CONNECT_WEBHOOK_SECRET in production-secrets; the plan fails closed while it is missing',
      'same Stripe mode (test or live) as STRIPE_SECRET_KEY',
      'docs/stripe-setup.md section 6',
    ])
      expect([part, gate.includes(part)]).toEqual([part, true]);
    expect(fem.validateManifest(m, rules)).toEqual([]);
    // A secret, not a flag: registered, with no closed value set.
    expect([rules.has(NAME), rules.get(NAME)?.values ?? null]).toEqual([true, null]);
  });

  it('P2 every Env Sync step env block that carries the github-secret sources carries this one from the same-named GitHub secret', () => {
    const sources = githubSecrets(manifest());
    expect(sources.length).toBeGreaterThan(0);
    const blocks = syncSteps().filter((s) =>
      Object.keys(s.env ?? {}).some((k) => sources.includes(k)),
    );
    expect(blocks.map((s) => s.name)).toEqual([
      'Plan (names, status and actions only)',
      'Stage the planned changes (apply mode only; no restart)',
    ]);
    for (const s of blocks)
      expect([s.name, s.env?.[NAME]]).toEqual([s.name, `\${{ secrets.${NAME} }}`]);
    // Inside each BEGIN SOURCES ... END SOURCES block of the workflow text, once per block.
    const blocksText = [...read(SYNC).matchAll(/# BEGIN SOURCES[^\n]*\n([\s\S]*?)# END SOURCES/g)];
    expect(blocksText).toHaveLength(2);
    for (const b of blocksText)
      expect(
        b[1].split('\n').filter((l) => l.trim() === `${NAME}: \${{ secrets.${NAME} }}`),
      ).toHaveLength(1);
  });

  it('P3 every signing secret the webhook verifier reads has exactly one production write path (fly-secrets-set.yml or a github-secret row)', () => {
    const verifier = signingSecretsTheVerifierReads(read(VERIFIER));
    // Not vacuous: the platform secret and the rotation slot are always read.
    expect(verifier).toEqual(
      expect.arrayContaining(['STRIPE_WEBHOOK_SECRET', 'STRIPE_WEBHOOK_SECRET_NEXT']),
    );
    // The registry's Stripe signing secrets are exactly the ones the verifier reads.
    const registered = ENV_RULES.map((r) => r.name)
      .filter((n) => /^STRIPE_[A-Z0-9_]*WEBHOOK_SECRET[A-Z0-9_]*$/.test(n))
      .sort();
    expect(registered).toEqual(verifier);
    // Every writer of each name: every workflow that sets or imports it, and the manifest.
    const writers = flyWriters(workflowTexts(ROOT), manifest());
    const declared = new Set(githubSecrets(manifest()));
    const paths: Array<[string, string[]]> = verifier.map((n) => [
      n,
      (writers.get(n) ?? []).map((w) =>
        w === MANIFEST_WRITER ? (declared.has(n) ? MANIFEST : `${MANIFEST} (declared unset)`) : w,
      ),
    ]);
    // Each wrong entry names the secret and the write paths it has (none, or two writers).
    const wrong = paths.filter(([n, p]) =>
      n in NO_PATH_EXCEPTIONS ? p.length !== 0 : p.length !== 1,
    );
    expect(wrong).toEqual([]);
    // Every exception is still read by the verifier and carries its reason.
    for (const [n, why] of Object.entries(NO_PATH_EXCEPTIONS))
      expect([n, verifier.includes(n), why.trim().length > 0]).toEqual([n, true, true]);
  });

  it('P4 no name fly-secrets-set.yml writes is also declared in the manifest (one writer per Fly name)', () => {
    const written = namesWrittenBySecretsSet();
    // Not vacuous: it owns the Stripe API key and the platform signing secret.
    expect(written).toEqual(expect.arrayContaining(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']));
    const m = manifest();
    const both = written.filter((n) => n in m.flags || n in m.secrets || n in m.gates);
    expect(both).toEqual([]);
    // And across every workflow file: no Fly name has two writers.
    const writers = flyWriters(workflowTexts(ROOT), m);
    expect([...writers].filter(([, w]) => w.length > 1)).toEqual([]);
  });

  describe('P5 the plan fails closed while the GitHub secret is empty (no Fly call)', () => {
    /** Shape-valid sources for every other github-secret row, so only this name can fail. */
    const OTHERS: Record<string, string> = {
      GOOGLE_CLIENT_IDS: 'a.apps.googleusercontent.com,b.apps.googleusercontent.com',
      MWB_AUTOSAVE_LOCK_TOKEN_SECRET: 'ab'.repeat(32),
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_leakcanary-Ab12_Cd34',
      SUPABASE_ANON_KEY: 'sb_publishable_leakcanary-Ef56_Gh78',
      VOICE_KEY_SIGNING_SECRET: 'leakcanary-voice-0123456789abcdef',
      SIGNUP_MARKER_SIGNING_SECRET: 'leakcanary-signup-0123456789abcdef',
      PUBLIC_LISTING_CURSOR_SECRET: 'leakcanary-cursor-0123456789abcdef',
    };
    // Shaped like a Stripe signing secret (STRIPE-PUBLISHABLE-PATH-BE added the shape rule).
    const CONNECT = 'whsec_leakcanary-connect-0123456789abcdef';
    /** Production as the manifest asserts it, without the Connect secret (absent on Fly today). */
    function plan(value: string | undefined) {
      const m = manifest();
      const env: Record<string, string | undefined> = { ...OTHERS, [NAME]: value };
      const sources = fem.sourceChecks(m, env);
      const fly = new Map<string, string>();
      const results: Record<string, string> = {};
      for (const [n, v] of [...Object.entries(m.flags), ...Object.entries(m.secrets)]) {
        if (v === 'unset' || n === NAME) continue;
        fly.set(n, 'Deployed');
        results[n] = v === 'present' ? 'present' : 'match';
      }
      results[NAME] = 'absent';
      return { sources, p: fem.planChanges(m, fly, { results }, sources) };
    }

    it.each<[string, string | undefined]>([
      ['not set', undefined],
      ['empty', ''],
      ['blank', '   \n'],
    ])('GitHub secret %s: one error naming it, with a Fix; nothing is set', (_label, value) => {
      const { sources, p } = plan(value);
      expect(sources[NAME]).toBe('empty');
      expect(p.errors).toEqual([
        expect.stringMatching(
          /^STRIPE_CONNECT_WEBHOOK_SECRET is declared "github-secret" but the GitHub Actions secret STRIPE_CONNECT_WEBHOOK_SECRET is empty or not set for this workflow\. Fix: /,
        ),
      ]);
      expect(p.rows.find((r) => r.name === NAME)?.action).toBe('error');
      expect([p.setSecrets, p.setFlags, p.unset]).toEqual([[], [], []]);
    });

    it('control: a signing-secret-shaped value passes the source check and is set, never shown', () => {
      const { sources, p } = plan(CONNECT);
      expect(sources[NAME]).toBe('ok');
      expect(p.errors).toEqual([]);
      expect(p.setSecrets).toEqual([NAME]);
      expect(p.rows.find((r) => r.name === NAME)).toMatchObject({
        action: 'set',
        reason: 'not on Fly',
      });
      expect(leaksIn(JSON.stringify([sources, p]), ['leakcanary', CONNECT])).toEqual([]);
    });
  });
});
