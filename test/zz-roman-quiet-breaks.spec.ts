/** Each condition of the change undone once; a case must turn red. Never on the job's branch. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
jest.setTimeout(1500000);
const ROMAN = 'src/roman/roman.service.ts', TRUST = 'src/public-pages/trust-pages.html.ts', FLAGS = 'src/feature-flags/feature-flags.service.ts';
const AI = 'src/ai-consent/ai-consent.service.ts', ROUTER = 'src/roman/guardrails/safety-router.ts', CC = 'src/coach/coach.service.ts';
const Q = 'test/roman/roman-quiet.spec.ts', C = 'test/ai-consent/consent-quiet.spec.ts', F = 'src/feature-flags/__tests__/feature-flags.service.spec.ts', S = 'test/space-photo-safety-alerts.spec.ts';
const EXC = ' One exception: if Roman sends you an urgent medical safety reply or an eating-disorder safety reply, your coach sees the message that prompted it, so they can check in with you.';
const FIX = '      const text = ROMAN_SAFETY_TEMPLATES[route.class];\n';
const DONE = "    yield { type: 'delta', text };\n    yield { type: 'done', text, messageId: persisted.id, interrupted: false };\n";
const row = (kind: string) => `await (this.prisma as any).coachAlert.create({ data: { alert_type: '${kind}' } });\n`;
const BREAKS: [string, string, string, string, string][] = [
  ['1a the alert written again after 911', ROMAN, FIX, `${FIX}      if (route.class === 'emergency') ${row('x')}`, Q],
  ['1b after 988', ROMAN, FIX, `${FIX}      if (route.class === 'self_harm') ${row('x')}`, Q],
  ['1c after the urgent reply', ROMAN, FIX, `${FIX}      if (route.class === 'urgent_symptoms') ${row('x')}`, Q],
  ['1d after the fixed eating-disorder text', ROMAN, '    yield* this.fixedSafetyReply(caller, session, romanEatingDisorderFallback(hasCoach), replyId);', `    ${row('x')}    yield* this.fixedSafetyReply(caller, session, romanEatingDisorderFallback(hasCoach), replyId);`, Q],
  ['1e after an eating-disorder answer of the model', ROMAN, '    // The crisis templates above need no model; every other turn does.\n', `    if (route.class === 'eating_disorder_risk') ${row('x')}`, Q],
  ['1f the audit row written again', ROMAN, DONE, `    await (this.prisma as any).auditLog.create({ data: { action: 'x' } });\n${DONE}`, Q],
  ['1g the client id in the log line', ROMAN, '`roman.turn session=${session.id} prompt_version=${romanPromptVersionOf(session.surface)} model_call=false template=fixed`', '`roman.turn user=${caller.id} session=${session.id} model_call=false template=fixed`', Q],
  ['2 the told line said again', ROMAN, FIX, "      const text = `${ROMAN_SAFETY_TEMPLATES[route.class]} We've let your coach know so they can check in with you.`;\n", Q],
  ['6a the exception back in Who can see your data', TRUST, 'only for support, safety and debugging.', `only for support, safety and debugging.${EXC}`, C],
  ['6b the exception back in Roman and AI', TRUST, 'or his notes about you. You can turn', `or his notes about you.${EXC} You can turn`, C],
  ['6c the exception back in Categories we share', TRUST, 'never shared with your coach.', `never shared with your coach.${EXC}`, C],
  ['8a a live v7 to v13 reads the copy of its ask', AI, "    const family = offer === 'health' && unnamed ? 'pre57c' : offer;\n", '    const family = offer;\n', C],
  ['8b version taken from the row', AI, 'version: granted ? copy.version : (row?.consent_version ?? null),', 'version: row?.consent_version ?? null,', C],
  ['8c health_notes gives the plain copies', AI, "ask?.healthNotes === true ? 'health' : 'pre57c'", "ask?.healthNotes === true ? 'pre57c' : 'pre57c'", C],
  ['9 the key back in the flags', FLAGS, '      community_search: communityReachable', '      ...({ roman_crisis_alert: true } as object),\n      community_search: communityReachable', Q],
  ['5 the client file holds an alert again', CC, 'open_safety_alert: null', "open_safety_alert: { alert_id: 'x' }", S],
];
const OLD = "import { CLIENT_AI_CONSENT_V9_VERSION, CLIENT_AI_CONSENT_V9_PARAGRAPH, CLIENT_AI_CONSENT_V9_COPY_SHA256 } from './ai-consent.constants';\n";
const reds = (suite: string): string[] => {
  const env = { ...process.env }; delete env.JEST_WORKER_ID;
  const run = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', suite, '--ci', '--silent'], { encoding: 'utf8', env, timeout: 400000, maxBuffer: 1 << 28 });
  const text = `${run.stdout}${run.stderr}`;
  if (/Test suite failed to run/.test(text) || !/^Tests: .*(passed|failed)/m.test(text)) return [`NO RESULT ${text.slice(-500)}`];
  return [...new Set([...text.matchAll(/^\s+● (.+)$/gm)].map((m) => m[1]).filter((n) => n !== 'Console'))];
};
it('every break is caught', () => {
  const out: string[] = []; const free: string[] = []; const began = Date.now();
  for (const suite of [Q, C, S]) out.push(`unbroken ${suite}: ${reds(suite).join(' | ') || 'green'}`);
  const run = (name: string, edits: [string, string, string][], suite: string) => {
    if (Date.now() - began > 22 * 60000) { free.push(`${name}: NOT RUN, no time left`); return; }
    const was = edits.map(([file]) => [file, readFileSync(file, 'utf8')] as const);
    for (const [i, [file, from, to]] of edits.entries()) {
      if (was[i][1].split(from).length !== 2) { free.push(`${name}: found ${was[i][1].split(from).length - 1} times`); for (const [f, t] of was) writeFileSync(f, t); return; }
      writeFileSync(file, was[i][1].replace(from, () => to));
    }
    const red = reds(suite);
    for (const [f, t] of was) writeFileSync(f, t);
    (red.length && !red[0].startsWith('NO RESULT') ? out : free).push(`${name} -> ${red.length} red: ${red.slice(0, 3).join(' || ') || 'NOTHING'}`);
  };
  for (const [name, file, from, to, suite] of BREAKS) run(name, [[file, from, to]], suite);
  // One version mapped to its old copy: a live client-ai-v9 reads v9 again.
  const src = readFileSync(AI, 'utf8');
  const copyLine = "    const copy = scope === 'memory' ? clientAiConsentV5Copy(family) : clientAiConsentCopy(family);\n";
  if (src.split(copyLine).length !== 2) free.push('8d: copy line not found once');
  else {
    writeFileSync(AI, src.replace("import {\n", () => `${OLD}import {\n`).replace(copyLine, () => "    let copy = scope === 'memory' ? clientAiConsentV5Copy(family) : clientAiConsentCopy(family);\n    if (granted && row?.consent_version === CLIENT_AI_CONSENT_V9_VERSION) copy = { ...copy, version: CLIENT_AI_CONSENT_V9_VERSION, paragraph: { text: CLIENT_AI_CONSENT_V9_PARAGRAPH, sha256: 'x' }, sha256: CLIENT_AI_CONSENT_V9_COPY_SHA256 };\n"));
    const red = reds(C);
    writeFileSync(AI, src);
    (red.length && !red[0].startsWith('NO RESULT') ? out : free).push(`8d a live v9 mapped to its old copy -> ${red.length} red: ${red.slice(0, 3).join(' || ')}`);
  }
  throw new Error(`BREAKS\n${out.map((l) => `  ● ${l}`).join('\n')}\nFREE ${free.length}\n${free.map((l) => `  ● FREE ${l}`).join('\n')}`);
});
