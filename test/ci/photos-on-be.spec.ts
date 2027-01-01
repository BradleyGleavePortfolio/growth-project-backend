/**
 * PHOTOS-ON-BE (owner list item 27; #ALM-E121 reading 5: space chat photos are v1; #ALM-E116:
 * switch-on approved in advance): the production switch list turns on FEATURE_COMMUNITY_IMAGES.
 * Its gate says who turned it on and keeps the kill, the photo check key's note no longer asks the
 * owner to set the key (it is live on Fly since the 06dbe5ef deploy, 12-10), the registry row goes
 * ON, and the Env Sync plan from this manifest sets exactly that one name. Every other flag, gate,
 * secret and excluded line stays as at e9fe907a (PH2). STRIPE-CONNECT-SECRET-PATH-BE later added
 * the STRIPE_CONNECT_WEBHOOK_SECRET secret row and its gate; those two lines are pinned in
 * test/ci/stripe-connect-secret-path-be.spec.ts, so PH2 leaves them out. WATCH-PROMPTS-OFF-BE
 * (#CABO-E35) later took the coach prompts from wearable data off; that switch and its gate are pinned
 * in test/ci/watch-prompts-off-be.spec.ts, so PH2 leaves them out as well.
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

import * as fem from '../../scripts/fly-env/fly-env-manifest';
import { parseRegistry, type RegistryRow } from '../prod-readiness/registry-loader';
import { validateCli, withoutReturnUrls } from './without-return-urls';

const ROOT = join(__dirname, '..', '..');
const MANIFEST = '.github/fly-env-desired-state.json';
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const text = withoutReturnUrls(read(MANIFEST)); // CONNECT-RETURN-URLS-BE's four lines aside
const manifest = fem.parseManifestText(text);
const raw: Record<string, Record<string, string>> = JSON.parse(text);
const rules = fem.extractEnvRules(read('src/common/env-validation.ts'));
const rows = new Map(parseRegistry(read('prod-switches.yml')).switches.map((r) => [r.name, r]));

const PHOTOS = 'FEATURE_COMMUNITY_IMAGES';
const KEY = 'PHOTO_CHECK_OPENAI_API_KEY';
/** The three lines this change writes: the switch, its gate and the key's note. */
const CHANGED: Record<string, string[]> = {
  flags: [PHOTOS],
  gates: [PHOTOS],
  secrets: [],
  excluded: [KEY],
};
/** The switch WATCH-PROMPTS-OFF-BE took off after this PR (its value and its gate). */
const LATER = 'FEATURE_COMMUNITY_WEARABLE_PROMPTS';
/** Lines STRIPE-CONNECT-SECRET-PATH-BE added after this PR, pinned in test/ci/stripe-connect-secret-path-be.spec.ts. */
const ADDED_LATER: Record<string, string[]> = {
  flags: [],
  gates: ['STRIPE_CONNECT_WEBHOOK_SECRET'],
  secrets: ['STRIPE_CONNECT_WEBHOOK_SECRET'],
  excluded: [],
};
/** A block as it was before ADDED_LATER: the added names left out, the order kept. */
const before = (block: string): Record<string, string> =>
  Object.fromEntries(Object.entries(raw[block]).filter(([k]) => !ADDED_LATER[block].includes(k)));

/** First 16 hex of sha256(JSON.stringify(value)), per name, at e9fe907a, the changed lines left out. */
const pin = (v: unknown): string =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const FLAG_PINS: Record<string, string> = {
  FEATURE_AI_CONSENT_LEDGER_ENABLED: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_SCHEMA: 'ac66e3bc9621458d',
  FEATURE_COMMUNITY_API: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_POSTS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_MESSAGES: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_PUSH: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_REALTIME: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_VOICE_NOTES: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT: 'ac66e3bc9621458d',
  FEATURE_COMMUNITY_SPACE_PUSH: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_MENTIONS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_DM: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_ACKS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_PLAN_TAGS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_SEARCH: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_TELEMETRY: 'ac66e3bc9621458d',
  FEATURE_COMMUNITY_WEARABLE_PROMPTS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_AI_TRIAGE: 'ac66e3bc9621458d',
  FEATURE_COMMUNITY_CHALLENGES: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_EVENTS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_CLASSROOM_POSTS: '18d10c7d2b4b04aa',
  FEATURE_MESSAGING_CORE_V2: '18d10c7d2b4b04aa',
  FEATURE_MESSAGING_SPACE_ROWS_OFF: 'ac66e3bc9621458d',
  BILLING_ENFORCEMENT: 'ac66e3bc9621458d',
  BOOKING_REMINDERS_ENABLED: '990c23868b965814',
  SIGNUP_ROLE_CHOICE_ENABLED: 'ac66e3bc9621458d',
  FEATURE_COACHLESS_HOME: '18d10c7d2b4b04aa',
  COACH_WELCOME_SCHEDULER_ENABLED: 'ac66e3bc9621458d',
  WORKOUT_REMINDERS_ENABLED: 'ac66e3bc9621458d',
  CRISP_ENABLED: '076de6e730df0b4c',
  FEATURE_WEARABLES_INGEST_POST: '18d10c7d2b4b04aa',
  FEATURE_MWB_TEMPLATES: '18d10c7d2b4b04aa',
  FEATURE_MWB_AUTOSAVE_UNDO: '18d10c7d2b4b04aa',
  FEATURE_MWB_AI_LIVE_CREATE: '18d10c7d2b4b04aa',
  AI_GATEWAY_ENABLED: '18d10c7d2b4b04aa',
  AI_GATEWAY_PROVIDER: '8d328adf33a6cb60',
  AI_GATEWAY_CAPABILITIES: 'ad38e511c7a07e1c',
  AI_GATEWAY_REQUIRE_APPROVAL: 'ac66e3bc9621458d',
  FEATURE_NAMED_REGIMES: '18d10c7d2b4b04aa',
  FEATURE_DUNNING_V2: '18d10c7d2b4b04aa',
  FEATURE_COACH_CODE_TOOLS: '18d10c7d2b4b04aa',
  FEATURE_COACH_BROADCASTS: '18d10c7d2b4b04aa',
  FEATURE_COACH_PAYMENT_ACTIONS: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_CHAT_ENABLED: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_ADJUST_ENABLED: '18d10c7d2b4b04aa',
  FEATURE_CLIENT_PATH_COPILOT: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_MEMORY: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_PLAYBOOK: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_TOOLS: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_COACH_REVIEWED_AT: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_FIRST_PAYMENT: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_THREE_ARC_COUNTS: '18d10c7d2b4b04aa',
  FEATURE_ROMAN_COPY_V2: '18d10c7d2b4b04aa',
  APPLE_AUDIENCES: '2e0a7b5251c35351',
  APPLE_NONCE_REQUIRED: 'ac66e3bc9621458d',
  GDPR_SCRUB_DRY_RUN: '076de6e730df0b4c',
  COACH_AI_PACK_SUCCESS_URL: 'ac66e3bc9621458d',
  COACH_AI_PACK_CANCEL_URL: 'ac66e3bc9621458d',
  FEATURE_GOOGLE_CALENDAR_SYNC: 'ac66e3bc9621458d',
  GOOGLE_CALENDAR_ENABLED: 'ac66e3bc9621458d',
  GOOGLE_MEET_ENABLED: 'ac66e3bc9621458d',
  ZOOM_ENABLED: '076de6e730df0b4c',
  FEATURE_SCOUT_INGEST: 'ac66e3bc9621458d',
  FEATURE_EXTENSION_PAIRING: 'ac66e3bc9621458d',
  FEATURE_PLAN_RENEWAL: '18d10c7d2b4b04aa',
  FEATURE_COACH_ACCOUNT_HOLD: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_ENABLED: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_DOCUSIGN_PROVIDER: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_NATIVE_CANVAS: 'ac66e3bc9621458d',
  FEATURE_ROMAN_CRISIS_ALERT: '18d10c7d2b4b04aa',
  FEATURE_SCOUT_RECONSTRUCT: 'ac66e3bc9621458d',
  FEATURE_WEARABLES_CLOUD_CONNECTORS: '18d10c7d2b4b04aa',
  RECONCILIATION_DAILY_ENABLED: '18d10c7d2b4b04aa',
  GUEST_PAY_PAGE_ENABLED: '18d10c7d2b4b04aa',
  CRON_COACH_AI_INSIGHT: '990c23868b965814',
};
const GATE_PINS: Record<string, string> = {
  BILLING_ENFORCEMENT: '5ff69d79ffed2316',
  FEATURE_AI_CONSENT_LEDGER_ENABLED: '50427ff8b021d1f7',
  FEATURE_COMMUNITY_SCHEMA: '34ba99ab8f00396a',
  FEATURE_COMMUNITY_API: '510ebc250542d001',
  FEATURE_COMMUNITY_POSTS: '1f7a39f8a71664a1',
  FEATURE_COMMUNITY_MESSAGES: 'b7b08d252dfa6ed5',
  FEATURE_COMMUNITY_PUSH: '518ed40c1038dd21',
  FEATURE_COMMUNITY_REALTIME: 'aa8a40d04286c037',
  FEATURE_COMMUNITY_VOICE_NOTES: '9bf17d428dfe2a04',
  FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT: '1aaa80099db3c5df',
  FEATURE_COMMUNITY_SPACE_PUSH: '959eb2d3135ea2f8',
  FEATURE_COMMUNITY_MENTIONS: 'ba08b0645bb9cffe',
  FEATURE_COMMUNITY_DM: '6d13abeb4f2aad19',
  FEATURE_COMMUNITY_ACKS: '52af7b35381c1993',
  FEATURE_COMMUNITY_PLAN_TAGS: 'cff316cd2dfc3170',
  FEATURE_COMMUNITY_SEARCH: 'd97f028d380b8dfd',
  FEATURE_COMMUNITY_TELEMETRY: '7c21fafc4b078762',
  FEATURE_COMMUNITY_WEARABLE_PROMPTS: '7ef15e433e515b85',
  FEATURE_COMMUNITY_AI_TRIAGE: 'b7aad8a978ce6ac8',
  FEATURE_COMMUNITY_CHALLENGES: '0fdbe6eb70669a5b',
  FEATURE_COMMUNITY_EVENTS: 'a554ff0640c6ef15',
  FEATURE_COMMUNITY_CLASSROOM_POSTS: 'b146be62295e2515',
  FEATURE_MESSAGING_CORE_V2: 'f2301be889dce6e2',
  FEATURE_MESSAGING_SPACE_ROWS_OFF: 'c3aa46bf1e12301c',
  BOOKING_REMINDERS_ENABLED: 'af4c473c93857158',
  SIGNUP_ROLE_CHOICE_ENABLED: 'fa1f027e04464ae8',
  FEATURE_COACHLESS_HOME: 'a102bd14acfc341c',
  COACH_WELCOME_SCHEDULER_ENABLED: '2f0b1702ce62c303',
  WORKOUT_REMINDERS_ENABLED: 'af908618ee95b098',
  CRISP_ENABLED: 'adfff3f23bf38625',
  FEATURE_WEARABLES_INGEST_POST: 'f8b734f1d40c7b7a',
  FEATURE_MWB_TEMPLATES: '5b51f9a727fd2eb1',
  FEATURE_MWB_AUTOSAVE_UNDO: '98c3bc3a83a84411',
  FEATURE_MWB_AI_LIVE_CREATE: '20a2089e60800f69',
  AI_GATEWAY_ENABLED: '8ea073ba709c101c',
  AI_GATEWAY_PROVIDER: 'c309f8eb06c61ecc',
  AI_GATEWAY_CAPABILITIES: '9403c687051df21f',
  AI_GATEWAY_REQUIRE_APPROVAL: '93551283520cdac7',
  FEATURE_NAMED_REGIMES: '5c032d242963b5f8',
  FEATURE_DUNNING_V2: '07f634121bb589e7',
  FEATURE_COACH_CODE_TOOLS: 'd8784f98127638b7',
  FEATURE_COACH_BROADCASTS: '4b656a025aa42235',
  FEATURE_COACH_PAYMENT_ACTIONS: '4126147ff002c6ba',
  FEATURE_ROMAN_CHAT_ENABLED: '30768e46650511da',
  FEATURE_ROMAN_ADJUST_ENABLED: '7161d199c60c7e5e',
  FEATURE_CLIENT_PATH_COPILOT: 'de523f0799084a83',
  FEATURE_ROMAN_MEMORY: '0c3ec206d9a4e9fe',
  FEATURE_ROMAN_PLAYBOOK: '119b161dc2422e68',
  FEATURE_ROMAN_TOOLS: '021c0fa91f48800e',
  FEATURE_ROMAN_COACH_REVIEWED_AT: '8de08f6f3579d0ca',
  FEATURE_ROMAN_FIRST_PAYMENT: '3e779061452937b1',
  FEATURE_ROMAN_THREE_ARC_COUNTS: '6172b0d3104c504f',
  FEATURE_ROMAN_COPY_V2: '2bfad41c2c5761cc',
  APPLE_AUDIENCES: 'd6a291fafb2360e5',
  APPLE_NONCE_REQUIRED: 'c07538da896e7617',
  GOOGLE_CLIENT_IDS: 'a5e11d2bc317960d',
  MWB_AUTOSAVE_LOCK_TOKEN_SECRET: 'd645a643b9be5b45',
  SUPABASE_SERVICE_ROLE_KEY: '727e7a975ba135bc',
  SUPABASE_ANON_KEY: '727e7a975ba135bc',
  GOOGLE_OAUTH_CLIENT_ID: '919dcf51c3aeccae',
  GOOGLE_OAUTH_CLIENT_SECRET: '919dcf51c3aeccae',
  GOOGLE_OAUTH_REDIRECT_URI: '919dcf51c3aeccae',
  METRICS_AUTH_TOKEN: 'e5c3e5316d3dd2fe',
  DATA_EXPORT_DOWNLOAD_SECRET: '6340a1ae471dae5e',
  CONTRACT_PDF_URL_SECRET: 'df442d78923870f2',
  SCHEDULING_WEBHOOK_SECRET: '935bdfa5fdab01fb',
  VOICE_KEY_SIGNING_SECRET: '69f3f4564eda12f8',
  SIGNUP_MARKER_SIGNING_SECRET: '304af0287f0bc24c',
  PUBLIC_LISTING_CURSOR_SECRET: '29cf8b0487e86270',
  GARMIN_WEBHOOK_SALT: '4b78d2fec97df2ec',
  WHOOP_WEBHOOK_SALT: 'decd864e9ed43b06',
  FITBIT_CLIENT_ID: 'decd864e9ed43b06',
  FITBIT_CLIENT_SECRET: 'decd864e9ed43b06',
  GARMIN_CLIENT_ID: 'decd864e9ed43b06',
  GARMIN_CLIENT_SECRET: 'decd864e9ed43b06',
  OURA_CLIENT_ID: 'decd864e9ed43b06',
  OURA_CLIENT_SECRET: 'decd864e9ed43b06',
  POLAR_CLIENT_ID: 'decd864e9ed43b06',
  POLAR_CLIENT_SECRET: 'decd864e9ed43b06',
  STRAVA_CLIENT_ID: 'decd864e9ed43b06',
  STRAVA_CLIENT_SECRET: 'decd864e9ed43b06',
  WAHOO_CLIENT_ID: 'decd864e9ed43b06',
  WAHOO_CLIENT_SECRET: 'decd864e9ed43b06',
  WHOOP_CLIENT_ID: 'decd864e9ed43b06',
  WHOOP_CLIENT_SECRET: 'decd864e9ed43b06',
  WITHINGS_CLIENT_ID: 'decd864e9ed43b06',
  WITHINGS_CLIENT_SECRET: 'decd864e9ed43b06',
  GDPR_SCRUB_DRY_RUN: '70b34f649537842e',
  COACH_AI_PACK_SUCCESS_URL: '569beaf92991837c',
  COACH_AI_PACK_CANCEL_URL: 'f5f5104d47115cf8',
  FEATURE_GOOGLE_CALENDAR_SYNC: '1f03a98d28e08923',
  GOOGLE_CALENDAR_ENABLED: '0c7437502ea08186',
  GOOGLE_MEET_ENABLED: '4e248a4cc72a1ff2',
  ZOOM_ENABLED: '16316e862b431ee7',
  FEATURE_SCOUT_INGEST: 'f2871410f3ccee59',
  FEATURE_EXTENSION_PAIRING: '1869cdf8511a7234',
  FEATURE_PLAN_RENEWAL: 'b5f8b8dcf7747965',
  FEATURE_COACH_ACCOUNT_HOLD: '517e597b1ed6ffcc',
  FEATURE_CONTRACTS_ENABLED: '8243c58423ebe595',
  FEATURE_CONTRACTS_DOCUSIGN_PROVIDER: 'ccaa00d32f4bcfba',
  FEATURE_CONTRACTS_NATIVE_CANVAS: '6cbcc913310ea5cc',
  FEATURE_ROMAN_CRISIS_ALERT: 'be6dd0dcd0c9330d',
  FEATURE_SCOUT_RECONSTRUCT: '5c0c6e5363ea6295',
  FEATURE_WEARABLES_CLOUD_CONNECTORS: '41793799c258d497',
  RECONCILIATION_DAILY_ENABLED: '2d58ea78270da526',
  GUEST_PAY_PAGE_ENABLED: '19c5d4576c224476',
  CRON_COACH_AI_INSIGHT: '735648e48ff8264b',
};
const EXCLUDED_PINS: Record<string, string> = {
  FEATURE_COMMUNITY_API_ALLOWLIST: 'fbf30aa7ba5bb401',
  HOUSE_COACH_USER_ID: 'b7f92655416f0c3a',
  FEATURE_BANK_PAYOUTS_V2: 'c4822460ef4255ef',
  FEATURE_STRIPE_TREASURY_PAYOUTS: 'c4822460ef4255ef',
  DIAGNOSTIC_AI_ENABLED: 'b8f20d78a5736736',
  LEADERBOARD_ENABLED: '0d07ad0f25e75e69',
};
const PINS: Record<string, Record<string, string>> = {
  flags: FLAG_PINS,
  gates: GATE_PINS,
  excluded: EXCLUDED_PINS,
};
/** sha256 of JSON.stringify of the 32 secrets at e9fe907a (the same as at e7bc67f1). */
const SECRETS_SHA = '57c6cfa8c64b1e08f4464acc8a63a159b56c5b9420efbf121782e29afb4252a5';
/** Pins of the key order of each block (the changed names included), of $comment, and the app. */
const ORDER_PINS: Record<string, string> = {
  flags: 'd4a5e8f906a7c531',
  gates: 'e129c70beeaebfa4',
  secrets: 'c99a02e27c6abcf7',
  excluded: 'a2232322547eb696',
};
const COMMENT_PIN = 'b33a48c6f0c55edd';
const TOP_KEYS = ['$comment', 'app', 'flags', 'secrets', 'gates', 'excluded'];

/** The gate text the photos switch carries after this change. */
const GATE =
  'SC-BE3 photos in the space chat (#167-7 IMAGES op 1): upload URL, image messages and erasure. Declared "true" by #ALM-E121 (owner 12-20, ledger 7897183529: "27 - photos should be v1") and #ALM-E116 (owner 12-20, ledger 7895781499: switch-on approved in advance) under A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). This ends R3\'s hold ("on, after Deploy Secrets (guide section 8) lands the key"): the photo check key PHOTO_CHECK_OPENAI_API_KEY is live on Fly since the 06dbe5ef deploy (12-10). Every photo and its caption are checked before they post; without the key every photo send is refused with 503 PHOTO_CHECK_UNAVAILABLE (fail closed). Main declared it unset until this change, so the next apply sets it. Needs FEATURE_COMMUNITY_API=true. Unset = off (only \'true\'); emergency kill: unset.';
/** The photo check key's note after this change: the owner's to-do is done. */
const KEY_NOTE =
  "PHOTO-CHECK-BE: the automatic photo check's own OpenAI key (#167-7 IMAGES op 1). A provider key like ANTHROPIC_API_KEY, not a switch, so this manifest does not manage it. The owner set it on Fly (#ALM-E74, #ALM-E79); it is live since the 06dbe5ef deploy (12-10), so FEATURE_COMMUNITY_IMAGES is on (docs/runbooks/launch-flags.md). If it is ever unset or its ghost value, every photo send is refused with 503 PHOTO_CHECK_UNAVAILABLE (fail closed) and boot logs one warning.";
/** The registry row's description after this change. */
const ROW =
  "Photos in the space chat (SC-BE3). Read via process.env[FEATURE_COMMUNITY_IMAGES]; unset = off (only 'true'). ON in production by A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE), #ALM-E121 (owner 12-20: photos are v1) and #ALM-E116 (owner 12-20: switch-on approved in advance); every photo passes the photo check first (PHOTO_CHECK_OPENAI_API_KEY, live since 12-10); the operator's Fly Env Sync applies it.";

/** The WRONG half of classifySwitch (test/deploy-readiness.spec.ts:553), as in all-on-be.spec.ts. */
const TRUTHY = ['1', 'true', 'on', 'yes', 'enabled'];
const FALSY = ['0', 'false', 'off', 'no', 'disabled'];
function isWrong(row: RegistryRow, declared: string): boolean {
  if (declared === 'unset' || declared.trim() === '') return false;
  const v = declared.trim().toLowerCase();
  if (row.prod_default === 'OFF') return TRUTHY.includes(v);
  if (row.prod_default === 'ON') return FALSY.includes(v);
  return false;
}

describe('PHOTOS-ON-BE: space chat photos on in the production switch list, nothing else moves', () => {
  it('PH1 photos read "true" over the community API switch; free voice notes and billing stay unset', () => {
    expect([PHOTOS, manifest.flags[PHOTOS]]).toEqual([PHOTOS, 'true']);
    expect(manifest.flags.FEATURE_COMMUNITY_API).toBe('true');
    for (const n of ['FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT', 'BILLING_ENFORCEMENT'])
      expect([n, manifest.flags[n]]).toEqual([n, 'unset']);
    expect([rules.get(PHOTOS)?.values, rules.get(PHOTOS)?.unsetIs]).toEqual([
      ['true', 'false'],
      'off',
    ]);
  });

  it('PH2 every other flag, gate, secret and excluded line is as at e9fe907a, in the same order', () => {
    const differs: string[] = [];
    for (const block of ['flags', 'gates', 'excluded']) {
      const now = before(block);
      const pins = PINS[block];
      for (const n of Object.keys(now).filter((k) => !CHANGED[block].includes(k) && k !== LATER))
        if (pins[n] !== pin(now[n])) differs.push(`${block}.${n}`);
      for (const n of Object.keys(pins)) if (!(n in now)) differs.push(`${block}.${n} (gone)`);
    }
    for (const block of Object.keys(ORDER_PINS))
      if (pin(Object.keys(before(block))) !== ORDER_PINS[block]) differs.push(`${block} (order)`);
    if (
      createHash('sha256')
        .update(JSON.stringify(before('secrets')))
        .digest('hex') !== SECRETS_SHA
    )
      differs.push('secrets');
    expect(differs).toEqual([]);
    expect(Object.keys(raw)).toEqual(TOP_KEYS);
    expect(pin(raw.$comment)).toBe(COMMENT_PIN);
    expect(raw.app).toBe('backend-spring-lake-3890');
    expect(
      [Object.keys(FLAG_PINS), Object.keys(GATE_PINS), Object.keys(EXCLUDED_PINS)].map(
        (k) => k.length,
      ),
    ).toEqual([75, 107, 6]);
  });

  it('PH3 the photos gate says who turned it on, that the key is live and fails closed, and keeps the kill', () => {
    expect(manifest.gates[PHOTOS]).toBe(GATE);
    for (const part of [
      '#ALM-E121',
      '#ALM-E116',
      'A1.10',
      'FEATURE_COMMUNITY_API=true',
      'Unset = off',
      'emergency kill: unset',
    ])
      expect([part, manifest.gates[PHOTOS].includes(part)]).toEqual([part, true]);
    for (const stale of ['stays unset until the owner turns it on', 'Default off', 'HELD OFF'])
      expect([stale, manifest.gates[PHOTOS].includes(stale)]).toEqual([stale, false]);
  });

  it('PH4 the photo check key stays excluded (never written by the sync); its note no longer asks the owner to set it', () => {
    expect(manifest.excluded[KEY]).toBe(KEY_NOTE);
    expect([KEY in manifest.flags, KEY in manifest.secrets, KEY in manifest.gates]).toEqual([
      false,
      false,
      false,
    ]);
    for (const stale of [
      'OWNER TO-DO',
      'Unset on Fly today',
      'before FEATURE_COMMUNITY_IMAGES turns on',
    ])
      expect([stale, manifest.excluded[KEY].includes(stale)]).toEqual([stale, false]);
  });

  it('PH5 the Env Sync plan from this manifest over the Fly state main left sets photos "true" and keeps the other 108', () => {
    expect(fem.validateManifest(manifest, rules)).toEqual([]);
    const fly = new Map<string, string>();
    const results: Record<string, string> = {};
    const sources: Record<string, string> = {};
    for (const [n, v] of [...Object.entries(manifest.flags), ...Object.entries(manifest.secrets)]) {
      sources[n] = 'ok';
      if (n === PHOTOS || v === 'unset') continue;
      fly.set(n, 'Deployed');
      results[n] = 'match';
    }
    // Main declared photos unset, so Fly does not hold it.
    results[PHOTOS] = 'absent';
    const p = fem.planChanges(manifest, fly, { results }, sources);
    expect(p.rows).toHaveLength(109);
    expect(p.setFlags).toEqual([[PHOTOS, 'true']]);
    expect([p.setSecrets, p.unset, p.errors, p.pending, p.unproven]).toEqual([[], [], [], [], []]);
    expect(p.rows.filter((r) => r.action === 'keep')).toHaveLength(108);
    expect(p.rows.find((r) => r.name === 'BILLING_ENFORCEMENT')?.action).toBe('keep');
    expect(p.rows.some((r) => r.name === KEY)).toBe(false);
  });

  it('PH6 registry: the photos row is ON with auto flip false and says who turned it on; no row contradicts its value', () => {
    const row = rows.get(PHOTOS);
    expect([row?.prod_default, row?.auto_flip_on_in_prod, row?.description]).toEqual([
      'ON',
      false,
      ROW,
    ]);
    const wrong = Object.keys(manifest.flags)
      .filter((n) => rows.has(n))
      .filter((n) => isWrong(rows.get(n)!, manifest.flags[n]));
    expect(wrong).toEqual([]);
  });

  it('PH7 the validator CLI passes with 52 flags declared with a value', () => {
    const out = validateCli(text);
    expect(out).toContain(
      'Desired state OK: 76 flags (52 declared with a value), 33 secrets, 7 excluded;',
    );
  });
});
