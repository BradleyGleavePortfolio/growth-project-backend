/**
 * ALL-ON-BE (A1.10, owner 10-26: every v1 feature on at launch): the production switch list
 * (.github/fly-env-desired-state.json) declares every v1 server switch on, the registry rows
 * (prod-switches.yml) agree with each value, the two added names have closed rules, and the
 * runbook carries their kill rows. Everything the owner or the operator held stays as it was at
 * e7bc67f1. One table-driven class test (T3) covers every managed flag. SWITCH-ON-BE turned five of
 * the nine OR-1217-3 holds on (#203-E181, #203-E182, #203-E183, #ALM-E116): live chat, voice notes,
 * coach payment actions, plan renewal and the pay page. The other four (#203-E159 D3; OR-1217-7 (c))
 * stay at main's off values, each gate saying why (T9). PHOTOS-ON-BE turned space chat photos on
 * (#ALM-E121, #ALM-E116) and rewrote the photo check key's excluded note (the key is live on Fly).
 * WATCH-PROMPTS-OFF-BE took the coach prompts from wearable data off again (#CABO-E35).
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

import { ENV_RULES } from '../../src/common/env-validation';
import * as fem from '../../scripts/fly-env/fly-env-manifest';
import { parseRegistry, type RegistryRow } from '../prod-readiness/registry-loader';
import { withoutReturnUrls } from './without-return-urls';

const ROOT = join(__dirname, '..', '..');
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
// CONNECT-RETURN-URLS-BE's four lines aside (./without-return-urls).
const manifest = fem.parseManifestText(
  withoutReturnUrls(read('.github/fly-env-desired-state.json')),
);
const flags = manifest.flags;
const rulesText = read('src/common/env-validation.ts');
const rules = fem.extractEnvRules(rulesText);
const registryText = read('prod-switches.yml');
const rows = new Map(parseRegistry(registryText).switches.map((r) => [r.name, r]));
const rowLine = (n: string): number => registryText.split('\n').indexOf(`  - name: ${n}`) + 1;
const runbook = read('docs/runbooks/launch-flags.md').split('\n');

const TWO = 'draft.create_workout_plan,draft.edit_workout_plan';
const CAPS_3 = `${TWO},draft.coach_message`;
/** Value (4) of AI_GATEWAY_CAPABILITIES (env-validation.ts:1064, operator ruling R1). */
const CAPS_4 = `${TWO},wearable_insight.client,wearable_insight.coach,draft.coach_message`;

/** List A: [name, value at e7bc67f1, value now]. */
const LIST_A: Array<[string, string, string]> = [
  ...['SPACE_PUSH', 'ACKS', 'PLAN_TAGS', 'SEARCH', 'CHALLENGES', 'EVENTS', 'CLASSROOM_POSTS'].map(
    (s): [string, string, string] => [`FEATURE_COMMUNITY_${s}`, 'unset', 'true'],
  ),
  ...['COACH_REVIEWED_AT', 'FIRST_PAYMENT', 'THREE_ARC_COUNTS', 'COPY_V2', 'CRISIS_ALERT'].map(
    (s): [string, string, string] => [`FEATURE_ROMAN_${s}`, 'unset', 'true'],
  ),
  ...['FEATURE_CLIENT_PATH_COPILOT', 'FEATURE_WEARABLES_CLOUD_CONNECTORS'].map(
    (n): [string, string, string] => [n, 'unset', 'true'],
  ),
  ['AI_GATEWAY_CAPABILITIES', CAPS_3, CAPS_4],
];
/**
 * Still held by OR-1217-3 (#203-E159 D3; OR-1217-7 (c)): off at main's value at bc4757c1, the same
 * as at e7bc67f1. Zoom stays "false", as main declares it (unset and "false" are both off).
 */
const HELD: Record<string, string> = {
  FEATURE_GOOGLE_CALENDAR_SYNC: 'unset',
  GOOGLE_CALENDAR_ENABLED: 'unset',
  GOOGLE_MEET_ENABLED: 'unset',
  ZOOM_ENABLED: 'false',
};
/** Taken off again by WATCH-PROMPTS-OFF-BE (#CABO-E35; test/ci/watch-prompts-off-be.spec.ts). */
const OFF_AGAIN: Record<string, string> = { FEATURE_COMMUNITY_WEARABLE_PROMPTS: 'unset' };
/** Turned on by SWITCH-ON-BE: [name, value at 354e3bb1, value now] (#203-E181, #203-E182, #203-E183, #ALM-E116). */
const SWITCH_ON: Array<[string, string, string]> = [
  ['FEATURE_COMMUNITY_REALTIME', 'false', 'true'],
  ['FEATURE_COMMUNITY_VOICE_NOTES', 'unset', 'true'],
  ['FEATURE_COACH_PAYMENT_ACTIONS', 'unset', 'true'],
  ['FEATURE_PLAN_RENEWAL', 'unset', 'true'],
];
/** Added after RECONCILIATION_DAILY_ENABLED, in this order (notes (b); R5); the pay page on (SWITCH-ON-BE). */
const ADDED: Array<[string, string]> = [
  ['GUEST_PAY_PAGE_ENABLED', 'true'],
  ['CRON_COACH_AI_INSIGHT', 'on'],
];
const ADDED_NAMES = ADDED.map(([n]) => n);
/** The four OR-1217-3 holds left after SWITCH-ON-BE, still managed and killable. */
const HELD_FOUR: Record<string, string> = { ...HELD };
/** Turned on by PHOTOS-ON-BE: [name, value at e9fe907a, value now] (#ALM-E121, #ALM-E116). */
const PHOTOS_ON: Array<[string, string, string]> = [['FEATURE_COMMUNITY_IMAGES', 'unset', 'true']];
/** Turned on at the merge-up: [name, value at 8fa0f624, value now] (#203-E145, #ALM-E88). */
const MU_ON: Array<[string, string, string]> = [
  ['FEATURE_COMMUNITY_MENTIONS', 'unset', 'true'],
  ['FEATURE_COMMUNITY_DM', 'unset', 'true'],
];
/** Held as main declares it (#ALM-E86). */
const MAIN_HELD: Record<string, string> = { CRISP_ENABLED: 'false' };

/** List E in the manifest: held as at e7bc67f1 (R3, v1.1, #ALM-D84 op 3, 203-D6 f, restrictions, notes (f)). */
const LIST_E: Record<string, string> = {
  ...Object.fromEntries(
    [
      'FEATURE_MESSAGING_SPACE_ROWS_OFF',
      'FEATURE_COMMUNITY_TELEMETRY',
      'FEATURE_COMMUNITY_AI_TRIAGE',
      'FEATURE_SCOUT_INGEST',
      'FEATURE_EXTENSION_PAIRING',
      'FEATURE_SCOUT_RECONSTRUCT',
      'FEATURE_CONTRACTS_ENABLED',
      'FEATURE_CONTRACTS_DOCUSIGN_PROVIDER',
      'FEATURE_CONTRACTS_NATIVE_CANVAS',
      'BILLING_ENFORCEMENT',
      'FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT',
      'AI_GATEWAY_REQUIRE_APPROVAL',
      'APPLE_NONCE_REQUIRED',
      'FEATURE_COMMUNITY_SCHEMA',
      'SIGNUP_ROLE_CHOICE_ENABLED',
      'COACH_WELCOME_SCHEDULER_ENABLED',
      'WORKOUT_REMINDERS_ENABLED',
      'FEATURE_COACH_ACCOUNT_HOLD',
      'COACH_AI_PACK_SUCCESS_URL',
      'COACH_AI_PACK_CANCEL_URL',
    ].map((n) => [n, 'unset']),
  ),
  GDPR_SCRUB_DRY_RUN: 'false',
  APPLE_AUDIENCES: 'com.growthproject.app',
  AI_GATEWAY_PROVIDER: 'anthropic',
};
/** Names already on at e7bc67f1: unchanged. */
const ALREADY_ON: Record<string, string> = {
  ...Object.fromEntries(
    [
      'FEATURE_AI_CONSENT_LEDGER_ENABLED',
      'FEATURE_COMMUNITY_API',
      'FEATURE_COMMUNITY_POSTS',
      'FEATURE_COMMUNITY_MESSAGES',
      'FEATURE_COMMUNITY_PUSH',
      'FEATURE_MESSAGING_CORE_V2',
      'FEATURE_COACHLESS_HOME',
      'FEATURE_WEARABLES_INGEST_POST',
      'FEATURE_MWB_TEMPLATES',
      'FEATURE_MWB_AUTOSAVE_UNDO',
      'FEATURE_MWB_AI_LIVE_CREATE',
      'AI_GATEWAY_ENABLED',
      'FEATURE_NAMED_REGIMES',
      'FEATURE_DUNNING_V2',
      'FEATURE_COACH_CODE_TOOLS',
      'FEATURE_COACH_BROADCASTS',
      'FEATURE_ROMAN_CHAT_ENABLED',
      'FEATURE_ROMAN_ADJUST_ENABLED',
      'FEATURE_ROMAN_MEMORY',
      'FEATURE_ROMAN_PLAYBOOK',
      'FEATURE_ROMAN_TOOLS',
      'RECONCILIATION_DAILY_ENABLED',
    ].map((n) => [n, 'true']),
  ),
  BOOKING_REMINDERS_ENABLED: 'on',
};
/** Never added (#ALM-E86, R2, b#987, R3, restriction, :1395, notes (f), list F). */
const NEVER_ADDED = [
  'FEATURE_TEAM_MODE',
  'GOOGLE_CALENDAR_WATCH_CHANNELS_ENABLED',
  'COACH_CODE_GATE_ENABLED',
  'LEGACY_PDF_RECEIPT_ENABLED',
  'FEATURE_SCOUT_PILOT_COACH_IDS',
  'EMAIL_DIGEST_CLIENT_DAILY_ENABLED',
  'SFEE_SETTLEMENT_SWEEP_ENABLED',
  'DIAGNOSTIC_AI_ENABLED',
  'LEADERBOARD_ENABLED',
  ...['ALLOW_SELF_SERVICE_BECOME_COACH', 'BUILD_WEEK_AUTO_START_ON_SIGNUP'],
  ...['COACH_ONBOARDING_AUTO_START', 'METRICS_ENABLED', 'PROFILE_ENABLED', 'RATELIMIT_ENABLED'],
  ...['BLOODWORK_STALE_DISABLED', 'CHECKOUT_RECEIPT_DISABLED', 'CHECKOUT_RECONCILE_DISABLED'],
  ...['CRM_LEAD_SYNC_DISABLED', 'AUDIT_LOGGING_ENABLED', 'ENABLE_API_DOCS', 'HELLOSIGN_TEST_MODE'],
  ...['COMMUNITY_CRISIS_CHECK_ENABLED', 'PTM_SCORING_ENABLED', 'COACH_EFFECTIVENESS_ENABLED'],
  ...['COACH_ALERT_RED_TRANSITION_ENABLED', 'BUILD_WEEK_ENABLED', 'COACH_BRIEF_ENABLED'],
  ...['COACH_BRIEF_NOTIFICATIONS_ENABLED', 'COACH_AI_BUDGET_ROLLOVER_ENABLED', 'NUDGE_ENABLED'],
  ...['EMAIL_DIGEST_CLIENT_ENABLED', 'EMAIL_DIGEST_COACH_ENABLED', 'DRIP_DISPATCHER_ENABLED'],
];
/**
 * sha256 of JSON.stringify of each block: the 32 secrets as at e7bc67f1; the 7 excluded as at
 * e7bc67f1 but the photo check key's note, which PHOTOS-ON-BE rewrote (test/ci/photos-on-be.spec.ts PH4).
 */
const BASE_SECRETS_SHA = '57c6cfa8c64b1e08f4464acc8a63a159b56c5b9420efbf121782e29afb4252a5';
const BASE_EXCLUDED_SHA = 'b3da129a506f38184755f7b027fc9b437916a9f8fbecf58c33ae8f324ccca320';
const sha = (o: unknown): string => createHash('sha256').update(JSON.stringify(o)).digest('hex');

/** List B: registry rows OFF -> ON (A1.10; R4 for the last two). */
const LIST_B = [
  'FEATURE_COMMUNITY_ACKS',
  'FEATURE_COMMUNITY_CHALLENGES',
  'FEATURE_WEARABLES_CLOUD_CONNECTORS',
  'FEATURE_AI_CONSENT_LEDGER_ENABLED',
  'FEATURE_DUNNING_V2',
];
/**
 * Registry rows that stay OFF: held by v1.1, #ALM-D84 op 3 and OR-1217-3 (main's rows). The
 * voice notes and pay page rows went ON with SWITCH-ON-BE, the photos row with PHOTOS-ON-BE; the
 * wearable prompts row went OFF with WATCH-PROMPTS-OFF-BE (#CABO-E35). The second step at sign-in
 * (TWO-STEP-BE) starts OFF: the store versions that can ask for it go out first.
 */
const HELD_OFF_ROWS = [
  'FEATURE_COMMUNITY_AI_TRIAGE',
  'FEATURE_COMMUNITY_WEARABLE_PROMPTS',
  'FEATURE_EXTENSION_PAIRING',
  'FEATURE_GOOGLE_CALENDAR_SYNC',
  'FEATURE_SCOUT_INGEST',
  'FEATURE_SCOUT_RECONSTRUCT',
  'GOOGLE_CALENDAR_ENABLED',
  'GOOGLE_MEET_ENABLED',
  'SECOND_STEP_ENABLED',
];

/**
 * The WRONG half of classifySwitch (test/deploy-readiness.spec.ts:553), on a declared value: an
 * OFF row whose value is truthy, or an ON row whose value is falsy. "unset" keeps the name off
 * Fly, which that function reads as not set, so it is never WRONG.
 */
const TRUTHY = ['1', 'true', 'on', 'yes', 'enabled'];
const FALSY = ['0', 'false', 'off', 'no', 'disabled'];
function isWrong(row: RegistryRow, declared: string): boolean {
  if (declared === 'unset' || declared.trim() === '') return false;
  const v = declared.trim().toLowerCase();
  if (row.prod_default === 'OFF') return TRUTHY.includes(v);
  if (row.prod_default === 'ON') return FALSY.includes(v);
  return false;
}

describe('ALL-ON-BE: every v1 server switch on in the production switch list (A1.10)', () => {
  it('T1 list A at target, the two adds last after RECONCILIATION_DAILY_ENABLED, each gate of a name on cites A1.10 and keeps its kill', () => {
    const off = [...LIST_A, ...MU_ON, ...SWITCH_ON, ...PHOTOS_ON]
      .filter(([n, , to]) => flags[n] !== to)
      .map(([n]) => [n, flags[n]]);
    expect(off).toEqual([]);
    expect(Object.keys(flags).slice(-3)).toEqual(['RECONCILIATION_DAILY_ENABLED', ...ADDED_NAMES]);
    expect(ADDED.map(([n]) => [n, flags[n]])).toEqual(ADDED);
    const gates = [
      ...LIST_A.map(([n]) => n),
      ...MU_ON.map(([n]) => n),
      ...SWITCH_ON.map(([n]) => n),
      ...PHOTOS_ON.map(([n]) => n),
      ...ADDED_NAMES,
    ]
      .filter((n) => !(n in HELD_FOUR))
      .filter(
        (n) => !/A1\.10/.test(manifest.gates[n] ?? '') || !/kill: unset\b/.test(manifest.gates[n]),
      );
    expect(gates).toEqual([]);
    expect(manifest.gates.FEATURE_COMMUNITY_REALTIME).toContain('#1055');
    expect(fem.validateManifest(manifest, rules)).toEqual([]);
  });

  it('T2 list E, the names already on, the OR-1217-3 holds, the secrets and excluded blocks as at e7bc67f1 (the key note aside); nothing else added', () => {
    const held = { ...LIST_E, ...ALREADY_ON, ...MAIN_HELD, ...HELD, ...OFF_AGAIN };
    const moved = Object.entries(held).filter(([n, v]) => flags[n] !== v);
    expect(moved).toEqual([]);
    const known = [
      ...LIST_A.map(([n]) => n),
      ...MU_ON.map(([n]) => n),
      ...SWITCH_ON.map(([n]) => n),
      ...PHOTOS_ON.map(([n]) => n),
      ...Object.keys(held),
    ].sort();
    expect(
      Object.keys(flags)
        .filter((n) => !ADDED_NAMES.includes(n))
        .sort(),
    ).toEqual(known);
    expect(NEVER_ADDED.filter((n) => n in flags || n in manifest.gates)).toEqual([]);
    // STRIPE-CONNECT-SECRET-PATH-BE later added one secret row, pinned in its own spec; left out here.
    const secrets = Object.fromEntries(
      Object.entries(manifest.secrets).filter(([k]) => k !== 'STRIPE_CONNECT_WEBHOOK_SECRET'),
    );
    expect([sha(secrets), sha(manifest.excluded)]).toEqual([BASE_SECRETS_SHA, BASE_EXCLUDED_SHA]);
  });

  it('T3 class: no declared flag value contradicts its registry row (classifySwitch WRONG)', () => {
    const named = Object.keys(flags).filter((n) => rows.has(n));
    expect(named.length).toBeGreaterThan(40);
    const wrong = named
      .filter((n) => isWrong(rows.get(n)!, flags[n]))
      .map((n) => `${n}="${flags[n]}" over ${rows.get(n)!.prod_default} row :${rowLine(n)}`);
    expect(wrong).toEqual([]);
  });

  it('T4 list B rows ON with auto flip false and an A1.10 description; only the seven held rows, the prompts row and the second step row are OFF', () => {
    const switched = [
      'FEATURE_COMMUNITY_VOICE_NOTES',
      'GUEST_PAY_PAGE_ENABLED',
      'FEATURE_COMMUNITY_IMAGES',
    ];
    const notOn = [...LIST_B, 'FEATURE_COMMUNITY_DM', ...switched].filter((n) => {
      const r = rows.get(n);
      return (
        !r || r.prod_default !== 'ON' || r.auto_flip_on_in_prod || !/A1\.10/.test(r.description)
      );
    });
    expect(notOn).toEqual([]);
    const offRows = [...rows.values()].filter((r) => r.prod_default === 'OFF').map((r) => r.name);
    expect(offRows.sort()).toEqual([...HELD_OFF_ROWS].sort());
  });

  it('T5 the two added rules are closed sets with unsetIs off, one line each under the name line', () => {
    for (const [n, values] of [
      ['CRON_COACH_AI_INSIGHT', ['on', 'off']],
      ['GUEST_PAY_PAGE_ENABLED', ['true', 'false']],
    ] as const) {
      const rule = ENV_RULES.find((r) => r.name === n);
      expect([n, rule?.values, rule?.unsetIs]).toEqual([n, values, 'off']);
      expect([n, rules.get(n)]).toEqual([n, { values, unsetIs: 'off' }]);
      const quoted = values.map((v) => `'${v}'`).join(', ');
      expect(rulesText).toContain(
        `    name: '${n}',\n    values: [${quoted}],\n    unsetIs: 'off',\n    tier: 'optional',\n`,
      );
    }
  });

  it('T6 runbook: line 24 names the fourth value; the kill table ends with the two rows the CLI prints', () => {
    expect(runbook[23]).toContain(`the manifest declares the fourth, \`${CAPS_4}\``);
    expect(runbook[23]).not.toContain('declares the third');
    const end = runbook.indexOf(
      'RECONCILIATION_DAILY_ENABLED | on | fly secrets set -a backend-spring-lake-3890 RECONCILIATION_DAILY_ENABLED=false (never unset: that turns it on) | "RECONCILIATION_DAILY_ENABLED": "false"',
    );
    expect(end).toBeGreaterThan(0);
    expect(runbook.slice(end + 1, end + 4)).toEqual([
      ...ADDED_NAMES.map(
        (n) => `${n} | off | fly secrets unset -a backend-spring-lake-3890 ${n} | "${n}": "unset"`,
      ),
      '```',
    ]);
  });

  it('T7 each FEATURE_* flag is "true", unset where unset means on, held in list E or by OR-1217-3, or taken off again', () => {
    const notOn = Object.entries(flags)
      .filter(([n]) => n.startsWith('FEATURE_'))
      .filter(([n, v]) => v !== 'true' && !(v === 'unset' && rules.get(n)?.unsetIs === 'on'))
      .filter(([n]) => !(n in LIST_E) && !(n in HELD) && !(n in OFF_AGAIN))
      .map(([n, v]) => `${n}=${v}`);
    expect(notOn).toEqual([]);
  });

  it('T8 AI_GATEWAY_CAPABILITIES is value (4): values[3] of its rule, in the :1064 order', () => {
    const values = rules.get('AI_GATEWAY_CAPABILITIES')?.values ?? [];
    expect(values[3]).toBe(CAPS_4);
    expect(ENV_RULES.find((r) => r.name === 'AI_GATEWAY_CAPABILITIES')?.values?.[3]).toBe(CAPS_4);
    expect(flags.AI_GATEWAY_CAPABILITIES).toBe(values[3]);
  });

  it('T9 the four OR-1217-3 holds left sit at the off values main declares; each gate cites OR-1217-3 and keeps its kill', () => {
    const names = Object.keys(HELD_FOUR);
    expect(names).toHaveLength(4);
    expect(Object.fromEntries(names.map((n) => [n, flags[n]]))).toEqual(HELD_FOUR);
    const gates = names.filter(
      (n) =>
        !/OR-1217-3/.test(manifest.gates[n] ?? '') ||
        !/emergency kill: unset\b/.test(manifest.gates[n]),
    );
    expect(gates).toEqual([]);
  });
});
