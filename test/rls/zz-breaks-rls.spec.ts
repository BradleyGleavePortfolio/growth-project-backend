import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const O = 'src/onboarding/onboarding.service.ts';
const M = 'src/macros/macros.service.ts';
const H = 'src/profile/profile.service.ts';
const R = 'src/roman/context/roman-client-context.service.ts';
const C = 'src/copilot/copilot-turn.ts';
const P = 'src/roman/guardrails/roman-post-check.ts';
const V = 'src/roman/roman.service.ts';
const live = ['test/rls/signup-keeps-coach-rls.spec.ts'];
const others = ['c8-sharecheck-rls', 'goal-moves-rls', 'coach-home-reads-rls', 'saves-true-rls', 'plan-ids-rls', 'coach-text-egress-rls'].map((n) => `test/rls/${n}.spec.ts`);
const plainCases = ['test/roman/roman-held-burn-post-check.spec.ts', 'test/copilot/copilot-turn.spec.ts'];
const units: string[] = ["test/actual-author-reads.spec.ts", "test/ai-consent/consent-coachless-grant.spec.ts", "test/ai-credits-exact-metering.spec.ts", "test/builder-note-be.spec.ts", "test/c1v2-c1-workout-day.spec.ts", "test/c6-server-prompts.spec.ts", "test/calorie-floor.spec.ts", "test/coach-home-cross-coach-reads.spec.ts", "test/coach-onboarding.controller.spec.ts", "test/coach-onboarding.service.spec.ts", "test/copilot/client-path-change.spec.ts", "test/copilot/copilot-turn.spec.ts", "test/copilot/copilot.service.spec.ts", "test/lo-1211-b1-consultation-master-unit.spec.ts", "test/ls-1211-unit-copy.spec.ts", "test/macros-coach-access.spec.ts", "test/macros-current-self.spec.ts", "test/meal-photo/meal-photo.spec.ts", "test/onboarding-audit-regressions.spec.ts", "test/onboarding.service.spec.ts", "test/profile-dob-only-save.spec.ts", "test/profile-goal-weight-clear.spec.ts", "test/profile-lean-onboarding-contract.spec.ts", "test/profile-put-concurrency.spec.ts", "test/profile-put-recompute.spec.ts", "test/r5-maintenance-hold.spec.ts", "test/renewal-offers-box.spec.ts", "test/roman-which-day.spec.ts", "test/roman/eval/roman-coach-style-134.eval.spec.ts", "test/roman/eval/roman-golden.eval.spec.ts", "test/roman/memory/roman-client-memory.augmenter.spec.ts", "test/roman/r11-coach-method.spec.ts", "test/roman/r11-seams.spec.ts", "test/roman/r11-t3-fu-post-check.spec.ts", "test/roman/r11-timeline-reader.spec.ts", "test/roman/r11-tool-loop.spec.ts", "test/roman/r4-calorie-floor-restate.spec.ts", "test/roman/r4d-context-floor.spec.ts", "test/roman/roman-c2-pool.spec.ts", "test/roman/roman-c2-rmn3-fixes.spec.ts", "test/roman/roman-chats.controller.spec.ts", "test/roman/roman-client-context-injection.spec.ts", "test/roman/roman-client-context.spec.ts", "test/roman/roman-coachless-post-check-132.spec.ts", "test/roman/roman-context-a2-fixes.spec.ts", "test/roman/roman-context-fresh-after-write.spec.ts", "test/roman/roman-context-round2.spec.ts", "test/roman/roman-context-wiring-b31.spec.ts", "test/roman/roman-copilot-turn.spec.ts", "test/roman/roman-erasure.sweep.spec.ts", "test/roman/roman-guardrails-rb121.spec.ts", "test/roman/roman-guardrails-round2.spec.ts", "test/roman/roman-guardrails-wiring.spec.ts", "test/roman/roman-guardrails.spec.ts", "test/roman/roman-held-burn-post-check.spec.ts", "test/roman/roman-launch-hardening.spec.ts", "test/roman/roman-post-check-day-claim.spec.ts", "test/roman/roman-requires-coach.spec.ts", "test/roman/roman-rmn2-fixes.spec.ts", "test/roman/roman-round2.spec.ts", "test/roman/roman-send-once-clear.spec.ts", "test/roman/roman-send-once-pending.spec.ts", "test/roman/roman-sse-error-contract.spec.ts", "test/roman/roman-streaming.spec.ts", "test/roman/roman-urgent-symptoms.spec.ts", "test/roman/roman.controller.spec.ts", "test/roman/roman.service.spec.ts", "test/send-once.table.spec.ts", "test/soreness-unasked.spec.ts", "test/sprint-b-macros.service.spec.ts", "test/timed-sets-context-be.spec.ts", "test/weightwall-coach-weight.spec.ts"];
type Edit = [string, string, string];
type Break = [string, 'live' | 'plain' | 'coach' | 'garmin' | 'words' | 'weight', Edit[]];
const notes = { weight: 'test/weightwall-coach-weight.spec.ts', coach: 'test/coach-sharing-coach-reads.spec.ts', garmin: 'test/wearables/connectors/garmin/garmin.connector.spec.ts', words: 'test/rls/package-words-rls.spec.ts' };
const newest = 'newest.ok ? newest.inputs : resolved.inputs;';
const bump = 'live && live.effective_from >= now ? new Date(+live.effective_from + 1) : now,';
const breaks: Break[] = [
  ['1a the end counts from the answers, not from the locked profile', 'live', [[O, newest, 'resolved.inputs;']]],
  ['1b option A: answers, and the date moves only over a row of a coach', 'live', [[O, newest, 'resolved.inputs;'], [O, bump, `live && !live.id.startsWith('auto-') && live.effective_from >= now ? new Date(+live.effective_from + 1) : now,`]]],
  ['1c the row is dated with the start of the end', 'live', [[O, bump, 'now,']]],
  ['2a the refusal is asked before the lock', 'live', [[M, `    const target = await this.prisma.$transaction(async (tx) => {\n      await lockProfileRow(tx, clientId);\n      await this.refuseTooLow(tx, clientId, dto, sees);`, `    await this.refuseTooLow(this.prisma, clientId, dto, sees);\n    const target = await this.prisma.$transaction(async (tx) => {\n      await lockProfileRow(tx, clientId);`]]],
  ['2b the refusal is asked in the transaction, before the lock', 'live', [[M, `      await lockProfileRow(tx, clientId);\n      await this.refuseTooLow(tx, clientId, dto, sees);`, `      await this.refuseTooLow(tx, clientId, dto, sees);\n      await lockProfileRow(tx, clientId);`]]],
  ['2d a coach who may not see the weight reads the number', 'weight', [[M, 'if (!sees) {', 'if (sees === null) {']]],
  ['2c a client save sees a coach number only up to its own start', 'live', [[H, 'effective_from: { lte: new Date() }', 'effective_from: { lte: now }']]],
  ['3a the number of the profile alone, asked as of today', 'live', [[R, ' ?? profile?.updated_at ?? now', ' ?? now']]],
  ['3b the method line without the day', 'live', [[R, ' on the day the number was worked out only', ' only']]],
  ['3c the method line without the surplus', 'live', [[R, 'taken away, a surplus stays.', 'taken away.']]],
  ['4a the suggestion knows the floor alone', 'live', [[C, 'Math.max(ctx.macro_method.floor_kcal ?? 1500, (held && current?.calories_kcal) || 0)', '(void held, ctx.macro_method.floor_kcal ?? 1500)']]],
  ['5a a held number is no burned number', 'live', [[P, "if (day !== 'past' && heldBurn(ctx, sentence, clause)) out.push(ctx.targets.calories);", '']]],
  ['5b the check is not told of the hold', 'live', [[V, ', held: ctx.macro_method.held }', ' }']]],
  ['4a plain', 'plain', [[C, 'Math.max(ctx.macro_method.floor_kcal ?? 1500, (held && current?.calories_kcal) || 0)', '(void held, ctx.macro_method.floor_kcal ?? 1500)']]],
  ['4b plain: a health yes is not asked', 'plain', [[C, 'ctx.safety_intake.clearance_recommended ||', '']]],
  ['4c plain: the age is not asked', 'plain', [[C, '(ctx.identity.age_years ?? NO_DEFICIT_UNDER_AGE) < NO_DEFICIT_UNDER_AGE', 'false']]],
  ['5a plain', 'plain', [[P, "if (day !== 'past' && heldBurn(ctx, sentence, clause)) out.push(ctx.targets.calories);", '']]],
  ['5b plain', 'plain', [[V, ', held: ctx.macro_method.held }', ' }']]],
  ['5c plain: any target counts as burned', 'plain', [[P, '!held || ', 'held === undefined || ']]],
  ['5d plain: a number at the floor counts too', 'plain', [[P, '(ctx.targets.calories ?? 0) <= (floor_kcal ?? 0) || ', '']]],
  ['5e plain: said in the past counts too', 'plain', [[P, ' || MOVED.test(sentence)', '']]],
  ['5f plain: said of a workout counts too', 'plain', [[P, " || !MOVEMENT.test(sentence)", ' || !!sentence']]],
  ['N1 the coach reads suite at 00:30 of the day', 'coach', [['test/coach-sharing-coach-reads.spec.ts', "const NOON = new Date('2026-12-01T12:00:00-08:00');", "const NOON = new Date('2026-12-01T00:30:00-08:00');"]]],
  ['N2 a second turns between since and now', 'garmin', [['src/wearables/connectors/garmin/garmin.connector.ts', 'const end = new Date();', 'const end = new Date(Date.now() + 1000);']]],
  ['N4a alerts that take 400 ms, the new wait: nothing may be red', 'words', [['src/notifications/emitters/message-received.emitter.ts', '    try {\n      const body = ', '    await new Promise((r) => setTimeout(r, 400));\n    try {\n      const body = ']]],
  ['N4b alerts that take 400 ms, the wait of 120 ms', 'words', [['src/notifications/emitters/message-received.emitter.ts', '    try {\n      const body = ', '    await new Promise((r) => setTimeout(r, 400));\n    try {\n      const body = '], ['test/rls/package-words-rls.spec.ts', '} while (open > 0);', '} while (open < 0);'], ['test/rls/package-words-rls.spec.ts', 'setTimeout(resolve, 5)', 'setTimeout(resolve, 120)']]],
];

const ADMIN = 'postgresql://postgres:postgres@localhost:5432';
const sql = (text: string) => execFileSync('psql', [`${ADMIN}/postgres`, '-XAtq', '-c', text]);
const say = (l: string) => process.stdout.write(`\n${l}\n`);
const { TEST_DATABASE_URL: _u, ...plain } = process.env;
const runJest = (args: string[], env: NodeJS.ProcessEnv) => {
  const r = spawnSync('npx', ['jest', ...args, '--json', '--outputFile=/tmp/zz.json'], { env, encoding: 'utf8', maxBuffer: 1 << 28 });
  const out = JSON.parse(readFileSync('/tmp/zz.json', 'utf8'));
  const red: string[] = [];
  for (const f of out.testResults) {
    const at = String(f.name).split('/').pop();
    if (f.assertionResults.length === 0) red.push(`DID NOT RUN ${at}: ${String(f.message).slice(0, 700)}`);
    for (const a of f.assertionResults)
      if (a.status !== 'passed' && a.status !== 'pending') red.push(`${at} :: ${a.title} | ${String(a.failureMessages[0]).split('\n').filter((x: string) => /Received|\+ |Error/.test(x)).slice(0, 3).join(' ; ').slice(0, 300)}`);
  }
  writeFileSync('/tmp/zz.json', '{"testResults":[]}');
  return `ran ${out.numTotalTests} in ${out.testResults.length} files | red ${red.length}${red.map((x) => `\nBREAKRED   ${x}`).join('')}${r.status === null ? ' KILLED' : ''}`;
};
const liveRun = (files: string[]) => {
  sql('DROP DATABASE IF EXISTS zz_break WITH (FORCE)');
  sql('CREATE DATABASE zz_break TEMPLATE rls_replay');
  return runJest(['--config', 'jest.rls.config.js', ...files, '--testTimeout=60000', '--runInBand'], { ...process.env, CI: 'true', TEST_DATABASE_URL: `${ADMIN}/zz_break` });
};
const plainRun = (files: string[], more: string[] = []) => runJest(['--config', 'jest.config.js', ...files, ...more], plain);

it('every break is run', () => {
  say(`BREAK 0 nothing broken, live | ${liveRun([...live, ...others, notes.words])}`);
  say(`BREAK 0 nothing broken, plain | ${plainRun([...units, notes.coach, notes.garmin, 'test/ci/stripe-publishable-path-be.spec.ts', 'test/ci/production-secrets-workflows.spec.ts', 'test/ci/stripe-connect-secret-path-be.spec.ts', 'test/ci/ls-1313-r1-secret-key-kind.spec.ts', 'test/ci/gate-docs.spec.ts', 'test/ci/delivery-artifact.spec.ts', 'test/stripe-docs-followup-be.spec.ts'], ['--maxWorkers=3'])}`);
  const missed: string[] = [];
  for (const [name, kind, edits] of breaks) {
    const before = new Map(edits.map(([f]) => [f, readFileSync(f, 'utf8')]));
    let ok = true;
    for (const [f, from, to] of edits) {
      const now = readFileSync(f, 'utf8');
      if (now.split(from).length !== 2) { ok = false; missed.push(`${name}: found ${now.split(from).length - 1} times`); }
      writeFileSync(f, now.replace(from, () => to));
    }
    if (ok) say(`BREAK ${name} | ${kind === 'live' ? liveRun(live) : kind === 'words' ? liveRun([notes.words]) : plainRun(kind === 'plain' ? plainCases : [notes[kind]], ['--runInBand'])}`);
    for (const [f, text] of before) writeFileSync(f, text);
  }
  expect(missed).toEqual([]);
}, 1_500_000);
