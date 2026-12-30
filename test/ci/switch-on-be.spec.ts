/**
 * SWITCH-ON-BE (#203-E181, #203-E182, #203-E183; #ALM-E116 and #ALM-E117: approved in advance): the
 * production switch list turns on plan renewal, the guest pay page, coach payment actions, voice
 * notes (free for every member) and live chat. Nothing else in .github/fly-env-desired-state.json
 * moves (SW2 pins every other value, gate, secret and excluded line as at 354e3bb1), the registry
 * rows agree, and the Env Sync plan from this manifest sets exactly the five names. PHOTOS-ON-BE
 * (#ALM-E121, #ALM-E116) later turned photos on and rewrote the photo check key's note; those three
 * lines are pinned in test/ci/photos-on-be.spec.ts, so SW2 leaves them out. STRIPE-CONNECT-SECRET-PATH-BE
 * later added the STRIPE_CONNECT_WEBHOOK_SECRET secret row and its gate; those two lines are pinned in
 * test/ci/stripe-connect-secret-path-be.spec.ts, so SW2 leaves them out too. WATCH-PROMPTS-OFF-BE
 * (#CABO-E35) later took the coach prompts from wearable data off; that switch and its gate are pinned
 * in test/ci/watch-prompts-off-be.spec.ts, so SW2 leaves them out as well.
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

/** The five names this change turns on. */
const SWITCHED = [
  'FEATURE_COMMUNITY_REALTIME',
  'FEATURE_COMMUNITY_VOICE_NOTES',
  'FEATURE_COACH_PAYMENT_ACTIONS',
  'FEATURE_PLAN_RENEWAL',
  'GUEST_PAY_PAGE_ENABLED',
];
/** Held as main declares them: voice notes stay free, billing is not enforced (#203-E183, #ALM-E116). */
const KEPT_OFF = ['FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT', 'BILLING_ENFORCEMENT'];
/** Lines PHOTOS-ON-BE and WATCH-PROMPTS-OFF-BE changed after this PR, pinned in their own specs. */
const LATER: Record<string, string[]> = {
  flags: ['FEATURE_COMMUNITY_IMAGES', 'FEATURE_COMMUNITY_WEARABLE_PROMPTS'],
  gates: ['FEATURE_COMMUNITY_IMAGES', 'FEATURE_COMMUNITY_WEARABLE_PROMPTS'],
  secrets: [],
  excluded: ['PHOTO_CHECK_OPENAI_API_KEY'],
};
/** Lines STRIPE-CONNECT-SECRET-PATH-BE added after this PR, pinned in test/ci/stripe-connect-secret-path-be.spec.ts. */
const ADDED_LATER: Record<string, string[]> = {
  flags: [],
  gates: ['STRIPE_CONNECT_WEBHOOK_SECRET'],
  secrets: ['STRIPE_CONNECT_WEBHOOK_SECRET'],
  excluded: [],
};

/** First 16 hex of sha256(JSON.stringify(value)), per name, at 354e3bb1, the five names left out. */
const pin = (v: unknown): string =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const FLAG_PINS: Record<string, string> = {
  FEATURE_AI_CONSENT_LEDGER_ENABLED: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_SCHEMA: 'ac66e3bc9621458d',
  FEATURE_COMMUNITY_API: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_POSTS: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_MESSAGES: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_PUSH: '18d10c7d2b4b04aa',
  FEATURE_COMMUNITY_IMAGES: 'ac66e3bc9621458d',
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
  FEATURE_COACH_ACCOUNT_HOLD: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_ENABLED: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_DOCUSIGN_PROVIDER: 'ac66e3bc9621458d',
  FEATURE_CONTRACTS_NATIVE_CANVAS: 'ac66e3bc9621458d',
  FEATURE_ROMAN_CRISIS_ALERT: '18d10c7d2b4b04aa',
  FEATURE_SCOUT_RECONSTRUCT: 'ac66e3bc9621458d',
  FEATURE_WEARABLES_CLOUD_CONNECTORS: '18d10c7d2b4b04aa',
  RECONCILIATION_DAILY_ENABLED: '18d10c7d2b4b04aa',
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
  FEATURE_COMMUNITY_IMAGES: 'aa2c822ca4bcbc99',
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
  FEATURE_COACH_ACCOUNT_HOLD: '517e597b1ed6ffcc',
  FEATURE_CONTRACTS_ENABLED: '8243c58423ebe595',
  FEATURE_CONTRACTS_DOCUSIGN_PROVIDER: 'ccaa00d32f4bcfba',
  FEATURE_CONTRACTS_NATIVE_CANVAS: '6cbcc913310ea5cc',
  FEATURE_ROMAN_CRISIS_ALERT: 'be6dd0dcd0c9330d',
  FEATURE_SCOUT_RECONSTRUCT: '5c0c6e5363ea6295',
  FEATURE_WEARABLES_CLOUD_CONNECTORS: '41793799c258d497',
  RECONCILIATION_DAILY_ENABLED: '2d58ea78270da526',
  CRON_COACH_AI_INSIGHT: '735648e48ff8264b',
};
const SECRET_PINS: Record<string, string> = {
  GOOGLE_CLIENT_IDS: '776e726cfbf681ca',
  MWB_AUTOSAVE_LOCK_TOKEN_SECRET: '776e726cfbf681ca',
  SUPABASE_SERVICE_ROLE_KEY: '776e726cfbf681ca',
  SUPABASE_ANON_KEY: '776e726cfbf681ca',
  GOOGLE_OAUTH_CLIENT_ID: '94332144d941eb12',
  GOOGLE_OAUTH_CLIENT_SECRET: '94332144d941eb12',
  GOOGLE_OAUTH_REDIRECT_URI: '94332144d941eb12',
  METRICS_AUTH_TOKEN: 'ac66e3bc9621458d',
  DATA_EXPORT_DOWNLOAD_SECRET: 'ac66e3bc9621458d',
  CONTRACT_PDF_URL_SECRET: 'ac66e3bc9621458d',
  SCHEDULING_WEBHOOK_SECRET: 'ac66e3bc9621458d',
  VOICE_KEY_SIGNING_SECRET: '776e726cfbf681ca',
  SIGNUP_MARKER_SIGNING_SECRET: '776e726cfbf681ca',
  PUBLIC_LISTING_CURSOR_SECRET: '776e726cfbf681ca',
  GARMIN_WEBHOOK_SALT: 'ac66e3bc9621458d',
  WHOOP_WEBHOOK_SALT: 'ac66e3bc9621458d',
  FITBIT_CLIENT_ID: 'ac66e3bc9621458d',
  FITBIT_CLIENT_SECRET: 'ac66e3bc9621458d',
  GARMIN_CLIENT_ID: 'ac66e3bc9621458d',
  GARMIN_CLIENT_SECRET: 'ac66e3bc9621458d',
  OURA_CLIENT_ID: 'ac66e3bc9621458d',
  OURA_CLIENT_SECRET: 'ac66e3bc9621458d',
  POLAR_CLIENT_ID: 'ac66e3bc9621458d',
  POLAR_CLIENT_SECRET: 'ac66e3bc9621458d',
  STRAVA_CLIENT_ID: 'ac66e3bc9621458d',
  STRAVA_CLIENT_SECRET: 'ac66e3bc9621458d',
  WAHOO_CLIENT_ID: 'ac66e3bc9621458d',
  WAHOO_CLIENT_SECRET: 'ac66e3bc9621458d',
  WHOOP_CLIENT_ID: 'ac66e3bc9621458d',
  WHOOP_CLIENT_SECRET: 'ac66e3bc9621458d',
  WITHINGS_CLIENT_ID: 'ac66e3bc9621458d',
  WITHINGS_CLIENT_SECRET: 'ac66e3bc9621458d',
};
const EXCLUDED_PINS: Record<string, string> = {
  FEATURE_COMMUNITY_API_ALLOWLIST: 'fbf30aa7ba5bb401',
  PHOTO_CHECK_OPENAI_API_KEY: '7c7d7972c4ce4923',
  HOUSE_COACH_USER_ID: 'b7f92655416f0c3a',
  FEATURE_BANK_PAYOUTS_V2: 'c4822460ef4255ef',
  FEATURE_STRIPE_TREASURY_PAYOUTS: 'c4822460ef4255ef',
  DIAGNOSTIC_AI_ENABLED: 'b8f20d78a5736736',
  LEADERBOARD_ENABLED: '0d07ad0f25e75e69',
};
const PINS: Record<string, Record<string, string>> = {
  flags: FLAG_PINS,
  gates: GATE_PINS,
  secrets: SECRET_PINS,
  excluded: EXCLUDED_PINS,
};
/** Pins of the key order of each block (the five names included), of $comment, and the app. */
const ORDER_PINS: Record<string, string> = {
  flags: 'd4a5e8f906a7c531',
  gates: 'e129c70beeaebfa4',
  secrets: 'c99a02e27c6abcf7',
  excluded: 'a2232322547eb696',
};
const COMMENT_PIN = 'b33a48c6f0c55edd';
const TOP_KEYS = ['$comment', 'app', 'flags', 'secrets', 'gates', 'excluded'];

/** The gate text each switched name carries after this change. */
const GATES: Record<string, string> = {
  FEATURE_COACH_PAYMENT_ACTIONS:
    'CF-COACH-PAY-BE-128; Declared "true" by #203-E183 (owner 12-18, ledger 7844660944: card payments on in v1; undoes OR-1217-3\'s hold) and A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). Absent on Fly at the last apply (Env Sync run 50318076690, 12-18), so the next apply sets it. Needs the coach payments routes under /v1/coach/clients/:clientId/payments (list, refund, pause/resume, cancel) deployed, which they are on main. Unset = off (only "true"; every route 404s and the coach_payment_actions flag reads false); emergency kill: unset (every payment-actions route returns 404 and the coach_payment_actions flag reads false; Stripe data and past refunds are kept).',
  FEATURE_PLAN_RENEWAL:
    "SWITCH-LIST-BE (agent 203); Declared \"true\" by #203-E183 (owner 12-18, ledger 7844660944: card payments on in v1; undoes OR-1217-3's hold) and A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). Absent on Fly at the last apply (Env Sync run 50318076690, 12-18), so the next apply sets it. On = the plan-renewal sequence runs after a plan ends normally (Day 0, Day 1 and Day 7: an app notification and an in-app pop-up each, plus a Home renew banner; src/checkout/plan-renewal); off = no sequence opens or sends, the renewal route is 404 and GET /v1/checkout/entitlement carries no renewal block. Unset = off (only 'true', any case); emergency kill: unset.",
  GUEST_PAY_PAGE_ENABLED:
    'GC-1 guest checkout web pay page at /p/:token (src/storefront/pay-page.controller.ts), with its pay-done set-password route and the share-token link (guest-checkout.service.ts). Declared "true" by #203-E183 (owner 12-18, ledger 7844660944: card payments on in v1; undoes OR-1217-3\'s hold) and A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). Absent on Fly at the last apply (Env Sync run 50318076690, 12-18), so the next apply sets it; deploy a main sha holding PAY-ON-BE\'s pay-page line before that apply. Google Pay is never offered on the page (#203-E159 D4): card, and Apple Pay where Stripe offers it. It serves only packages that already hold a share token, which no phone screen mints yet (PACKAGE-SHARE-LINK-M, a separate phone lane). Redirect check answered by #ALM-E72. Unset = off (GET /p/:token answers the unmounted-route 404; every reader is on only for exact "true"); emergency kill: unset (the pay page and its routes answer 404 again).',
  FEATURE_COMMUNITY_REALTIME:
    'Community live pings, ID-only, on each reader\'s private topic (#1055; service-level). Needs FEATURE_COMMUNITY_API=true. Declared "true" by #203-E182 (owner 12-18: test and turn on live chat) and #ALM-E116 (owner 12-20, ledger 7895781499: switch-on approved in advance) under A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). Proven by the free local proof in CI on the SWITCH-ON-BE head (#1055 checks: own topic only, only the server sends, removal, ban and move stop pings at once; test/rls/community-realtime-private-rls.spec.ts); no staging environment exists, so the #1055 staging check was not run. Main declared "false" until this change, so the next apply sets it, after the owner\'s read-only #1055 pg_policies check. Unset or "false" = off (only \'true\'); emergency kill: unset.',
  FEATURE_COMMUNITY_VOICE_NOTES:
    'Community voice notes (owner 10-01 20:32: ON at launch once voice notes are reportable: report target, report action, moderation queue, block parity, audited and device-passed). Declared "true" by #203-E181 (owner 12-18: voice notes go on in v1, Android included) and #ALM-E116 (owner 12-20, ledger 7895781499: switch-on approved in advance) under A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE). Free for every member: FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT stays unset. Main declared it unset until this change, so the next apply sets it. Needs FEATURE_COMMUNITY_API=true. Unset = off; emergency kill: unset.',
};
const GUEST_ROW =
  "GC-1 guest checkout web pay page at GET /p/:token. Unset = off (unmounted-route 404); only 'true' serves it. ON in production by #203-E183 (owner 12-18: card payments on in v1; undoes OR-1217-3's hold) and A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE); the operator's Fly Env Sync applies it on the owner's click.";
const VOICE_ROW =
  "Community voice notes (v3-3). Read via process.env[FEATURE_COMMUNITY_VOICE_NOTES]; unset = off (only 'true'). ON in production by A1.10 (owner 10-26: every v1 feature flipped on for launch; ALL-ON-BE), #203-E181 (owner 12-18: voice notes on in v1, Android included) and #ALM-E116 (owner 12-20: free for every member; FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT stays unset); the operator's Fly Env Sync applies it.";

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

describe('SWITCH-ON-BE: five switches on in the production switch list, nothing else moves', () => {
  it('SW1 the five read "true"; the entitlement gate and billing enforcement stay unset', () => {
    expect(SWITCHED.map((n) => [n, manifest.flags[n]])).toEqual(SWITCHED.map((n) => [n, 'true']));
    expect(KEPT_OFF.map((n) => [n, manifest.flags[n]])).toEqual(KEPT_OFF.map((n) => [n, 'unset']));
  });

  it("SW2 every other flag, gate, secret and excluded line is as at 354e3bb1 (PHOTOS-ON-BE's three and WATCH-PROMPTS-OFF-BE's two aside), in the same order", () => {
    const differs: string[] = [];
    for (const block of ['flags', 'gates', 'secrets', 'excluded']) {
      const now = Object.fromEntries(
        Object.entries(raw[block]).filter(([k]) => !ADDED_LATER[block].includes(k)),
      );
      const pins = PINS[block];
      for (const n of Object.keys(now).filter(
        (k) => !SWITCHED.includes(k) && !LATER[block].includes(k),
      ))
        if (pins[n] !== pin(now[n])) differs.push(`${block}.${n}`);
      for (const n of Object.keys(pins)) if (!(n in now)) differs.push(`${block}.${n} (gone)`);
      if (pin(Object.keys(now)) !== ORDER_PINS[block]) differs.push(`${block} (order)`);
    }
    expect(differs).toEqual([]);
    expect(Object.keys(raw)).toEqual(TOP_KEYS);
    expect(pin(raw.$comment)).toBe(COMMENT_PIN);
    expect(raw.app).toBe('backend-spring-lake-3890');
    expect(Object.keys(FLAG_PINS)).toHaveLength(71);
  });

  it('SW3 the five gates say who turned each on and keep the kill; none says HELD OFF', () => {
    expect(SWITCHED.map((n) => [n, manifest.gates[n]])).toEqual(SWITCHED.map((n) => [n, GATES[n]]));
    for (const n of ['FEATURE_COMMUNITY_REALTIME', 'FEATURE_COMMUNITY_VOICE_NOTES']) {
      expect([n, manifest.gates[n]]).toEqual([n, expect.stringContaining('emergency kill: unset')]);
      expect([n, manifest.gates[n].includes('HELD OFF')]).toEqual([n, false]);
    }
    expect(manifest.gates.FEATURE_COMMUNITY_VOICE_NOTES).toContain('FEATURE_COMMUNITY_API=true');
    expect(manifest.gates.FEATURE_COMMUNITY_VOICE_NOTES).toContain(
      'FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT',
    );
  });

  it('SW4 the Env Sync plan from this manifest over the Fly state main left sets the five to "true" and keeps the other 104', () => {
    expect(fem.validateManifest(manifest, rules)).toEqual([]);
    const fly = new Map<string, string>();
    const results: Record<string, string> = {};
    const sources: Record<string, string> = {};
    for (const [n, v] of [...Object.entries(manifest.flags), ...Object.entries(manifest.secrets)]) {
      sources[n] = 'ok';
      if (SWITCHED.includes(n) || v === 'unset') continue;
      fly.set(n, 'Deployed');
      results[n] = 'match';
    }
    // Main declared live chat "false", so Fly holds it; the other four were unset, so absent.
    fly.set('FEATURE_COMMUNITY_REALTIME', 'Deployed');
    results.FEATURE_COMMUNITY_REALTIME = 'differs';
    for (const n of SWITCHED.slice(1)) results[n] = 'absent';
    const p = fem.planChanges(manifest, fly, { results }, sources);
    expect(p.rows).toHaveLength(109);
    expect([...p.setFlags].sort()).toEqual(SWITCHED.map((n) => [n, 'true']).sort());
    expect([p.setSecrets, p.unset, p.errors, p.pending, p.unproven]).toEqual([[], [], [], [], []]);
    expect(p.rows.filter((r) => r.action === 'keep')).toHaveLength(104);
    expect(p.rows.find((r) => r.name === 'BILLING_ENFORCEMENT')?.action).toBe('keep');
  });

  it('SW5 registry: voice notes and the pay page ON, live chat still a stub; no row contradicts its value', () => {
    const voice = rows.get('FEATURE_COMMUNITY_VOICE_NOTES');
    const guest = rows.get('GUEST_PAY_PAGE_ENABLED');
    const live = rows.get('FEATURE_COMMUNITY_REALTIME');
    expect([voice?.prod_default, voice?.auto_flip_on_in_prod, voice?.description]).toEqual([
      'ON',
      false,
      VOICE_ROW,
    ]);
    expect([guest?.prod_default, guest?.auto_flip_on_in_prod, guest?.description]).toEqual([
      'ON',
      false,
      GUEST_ROW,
    ]);
    expect(live?.prod_default).toBe('STUB_ALLOWED');
    expect(
      ['FEATURE_PLAN_RENEWAL', 'FEATURE_COACH_PAYMENT_ACTIONS'].filter((n) => rows.has(n)),
    ).toEqual([]);
    const wrong = SWITCHED.filter((n) => rows.has(n)).filter((n) =>
      isWrong(rows.get(n)!, manifest.flags[n]),
    );
    expect(wrong).toEqual([]);
  });

  it('SW6 the validator CLI passes with 52 flags declared with a value (52 here, plus photos, less the wearable prompts)', () => {
    const out = validateCli(text);
    expect(out).toContain(
      'Desired state OK: 76 flags (52 declared with a value), 33 secrets, 7 excluded;',
    );
  });
});
