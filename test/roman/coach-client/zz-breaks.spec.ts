/** COACH-ROMAN-CLIENT-BE, only on the lane, never merged: each part undone alone, then its tests run on it. */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FINDER = 'src/roman/context/roman-coach-client.ts';
const TURNS = 'src/roman/context/roman-coach-client.service.ts';
const BLOCK = 'src/roman/context/roman-coach-client-block.ts';
const NUMBERS = 'src/roman/guardrails/roman-coach-numbers.ts';
const CHECK = 'src/roman/guardrails/roman-post-check.ts';
const ROMAN = 'src/roman/roman.service.ts';
const PROMPT = 'src/roman/roman.prompts.ts';
const RULES = 'src/roman/guardrails/roman-guardrail.contract.ts';
const MODULE = 'src/roman/roman.module.ts';
const MARK = 'src/copilot/copilot-turn.ts';
const ERASE = 'src/account-deletion/account-deletion.manifest.ts';
const EXPORT = 'src/data-export/data-export.service.ts';
const T = {
  f: 'test/roman/coach-client/find-client.spec.ts',
  b: 'test/roman/coach-client/block.spec.ts',
  n: 'test/roman/coach-client/numbers.spec.ts',
  t: 'test/roman/coach-client/turn.spec.ts',
  m: 'test/roman/roman-app-map.spec.ts',
  d: 'test/account-deletion/roman-coach-answers-erasure.spec.ts',
  x: 'test/data-export-roman-coach-answers.spec.ts',
};
type Break = [name: string, specs: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['nothing undone', 'fbntmdx', FINDER, `const NO_FIT`, `const NO_FIT`],
  // which client
  ['everyday words are names', 'f', FINDER, `if (!bare && everyday &&`, `if (!bare && false &&`],
  ['Hey Roman is a client', 'f', FINDER, ` || (n > 1 && NEVER_ALONE.has(word))`, ``],
  ['accents count', 'f', FINDER, `.replace(/[\\p{M}'\\u2019]/gu, '')`, ``],
  ['a letter of its own counts', 'f', FINDER, `.replace(/[łøđßæœı]/g, (c) => PLAIN[c])`, ``],
  ["the ending 's stays", 'f', FINDER, `m[0].replace(/['\\u2019]s$/i, '')`, `m[0]`],
  ['not the longest match', 'f', FINDER, `who = fit.rank > best.rank ? [client] : [...who, client];`, `who = [...who, client];`],
  ['first and middle name fit like a first name', 'f', FINDER, `return { rank: 50 + k,`, `return { rank: 2,`],
  ['no first with last around a middle name', 'f', FINDER, `if (n > 2 && stands(`, `if (false && stands(`],
  ['no bare answer', 'f', FINDER, `const bare = asked && said.length <= 2;`, `const bare = false;`],
  ['a name of one letter counts', 'f', FINDER, ` || !/\\p{L}.*\\p{L}/u.test(word)`, ``],
  ['no last name', 'f', FINDER, `return n > 1 && word === words[n - 1]`, `return false`],
  ['shouting is a capital letter', 'f', FINDER, `!starts && !shouted &&`, `!starts &&`],
  ['the start of a sentence is a name', 'f', FINDER, `!starts && !shouted &&`, `!shouted &&`],
  ['Jr. is a last name', 'f', FINDER, `!/^(jr|sr|ii|iii|iv)$/i.test(p)`, `true`],
  ['the second Sarah asks again', 'f', FINDER, `!h.clients.some((c) => sure.has(c.id))`, `true`],
  ['a name said twice counts twice', 'f', FINDER, `hits.findIndex((other) => idsOf(other) === idsOf(h)) === i,`, `true,`],
  ['one full name for two is asked like two', 'f', FINDER, `if (new Set(names.map(fold)).size === 1) {`, `if (names.length === 0) {`],
  ['every name of many', 'f', FINDER, `const MOST_BY_NAME = 5;`, `const MOST_BY_NAME = 50;`],
  ['a name as long as it was typed', 'fb', FINDER, `    .slice(0, 60)\n`, ``],
  // what a turn may hold
  ['the first reply decides, not the last', 't', TURNS, `orderBy: { created_at: 'desc' },`, `orderBy: { created_at: 'asc' },`],
  ['the answer to a question back is looked for everywhere', 't', TURNS, `Array.isArray(about) ? roster.filter((c) => about.includes(c.id)) : []`, `[]`],
  ['no follow-up', 't', TURNS, `roster.find((c) => c.id === about)`, `undefined`],
  ['AI help is not asked for', 't', TURNS, `!heldBack &&\n      (await this.egress.consentedClients([client.id], 'base', 'coach')).has(client.id);`, `!heldBack;`],
  ['the line stands under each follow-up', 't', TURNS, `heldBack || found.kind === 'one'`, `found.kind.length > 0`],
  ['no audit row', 't', TURNS, `void this.audit.write({`, `void ((_row: object) => undefined)({`],
  ['the audit row says nothing', 't', TURNS, `metadata: { view: 'roman_chat' },`, `metadata: {},`],
  ['a failed read ends the turn', 't', TURNS, `return { kind: 'held', about: client.id, line: notReadLine(first) };`, `throw err;`],
  ['a failed roster ends the turn', 't', TURNS, `return { kind: 'held' };\n    }\n\n`, `throw err;\n    }\n\n`],
  ['a failed read says the error', 't', TURNS, 'roman.coach_client_read_failed: ${romanErrorTag(err)}', 'roman.coach_client_read_failed: ${String(err)}'],
  ['the question names nobody in the store', 't', TURNS, `about: found.clients.map((c) => c.id),`, `about: ['nobody'],`],
  // the block
  ['an alert from a chat with Roman', 'b', BLOCK, `  type.startsWith('community_'),`, `  type.length > 0,`],
  ['the alert of another coach', 'b', BLOCK, `          coach_id: coachId,\n          alert_type:`, `          alert_type:`],
  ['a closed alert', 'b', BLOCK, `          acknowledged_at: null,\n`, ``],
  ['the newest alert', 'b', BLOCK, `orderBy: { created_at: 'asc' },`, `orderBy: { created_at: 'desc' },`],
  ['an alert on a client who left', 'b', BLOCK, `if (alert && client.coach_id === coachId) {`, `if (alert) {`],
  ['never asked is none', 'b', BLOCK, `if (saved.length === 0 && !asked) return notSaid;`, ``],
  ['any value is a list', 'b', BLOCK, `if (!Array.isArray(saved) || saved.some((word) => typeof word !== 'string')) {`, `if (saved === undefined) {`],
  ['none is a limit', 'b', BLOCK, `!/^(none|nothing|other|something else)$/.test(word)`, `!/^(other|something else)$/.test(word)`],
  ['a thirteenth word is dropped in silence', 'b', BLOCK, `const more = named.length > 12 || `, `const more = `],
  ['a word of any length', 'b', BLOCK, `cut(plain, 40)`, `plain`],
  ['a word of signs is dropped in silence', 'b', BLOCK, `return word.trim() && !plain ? 'other' :`, `return`],
  ['the way of eating is left out', 'b', BLOCK, `[profile.dietary_pattern ?? '', ...saved]`, `[...saved]`],
  ['only blanks is none', 'b', BLOCK, `return saved.length > 0 && !saved.some((word) => word.trim())`, `return saved.length < 0`],
  ['no fence', 'b', BLOCK, `fenceUntrusted(words).replace(/\\n/g, '');`, `words;`],
  ['workouts without the right', 'b', BLOCK, `may.has(ConsentScope.FITNESS_WORKOUTS)`, `may.size >= 0`],
  ['food without the right', 'b', BLOCK, `may.has(ConsentScope.FITNESS_FOOD_MACROS)`, `may.size >= 0`],
  ['weight without the right', 'b', BLOCK, `may.has(ConsentScope.FITNESS_BODY_METRICS)`, `may.size >= 0`],
  ['check-ins without the right', 'b', BLOCK, `may.has(ConsentScope.FITNESS_HABITS_PROGRESS)`, `may.size >= 0`],
  ['fifteen days', 'b', BLOCK, `addDays(today, -13)`, `addDays(today, -14)`],
  ['every workout is of this week', 'b', BLOCK, `rows.filter((r) => day(r) >= monday)`, `rows`],
  ['today is missed already', 'b', BLOCK, `open.filter((r) => day(r) < today)`, `open.filter((r) => day(r) <= today)`],
  ['eight days of food', 'b', BLOCK, `addDays(today, -6)`, `addDays(today, -7)`],
  ['one serving each', 'b', BLOCK, ` * (e.quantity_multiplier || 1)`, ``],
  ['one day as many', 'b', BLOCK, `n === 1 ? 'day; on that day' : 'days; on those days'`, `'days; on those days'`],
  ['a target that was replaced', 'b', BLOCK, `where: { client_id: clientId, archived_at: null, effective_from: { lte: now } },`, `where: { client_id: clientId, effective_from: { lte: now } },`],
  ['a target that starts later', 'b', BLOCK, `where: { client_id: clientId, archived_at: null, effective_from: { lte: now } },`, `where: { client_id: clientId, archived_at: null },`],
  ["no target but a coach's", 'b', BLOCK, `target?.calories_kcal ?? client.profile?.macro_target_calories,`, `target?.calories_kcal,`],
  ['no weight inside a fortnight', 'b', BLOCK, ` ?? other[other.length - 1]`, ``],
  ['the weight before the last, not of a fortnight ago', 'b', BLOCK, `other.find((w) => ymd(w.date) <= fortnightBefore)`, `other.find((w) => ymd(w.date) <= today)`],
  ['any note is quoted', 'b', BLOCK, `classifySafety(note).class === 'normal'`, `note.length > 0`],
  ['a note of any length', 'b', BLOCK, `cut(note, NOTE_MAX)`, `note`],
  ['a block of any length', 'b', BLOCK, `while (text().length > COACH_CLIENT_BLOCK_MAX &&`, `while (text().length < 0 &&`],
  ["another coach's title", 'b', BLOCK, `r.assigned_by_coach_id === coachId || allowing.has(r.assigned_by_coach_id)`, `r.assigned_by_coach_id.length > 0`],
  ["the coach's days", 'b', BLOCK, `ownZone ?? coachZone ??`, `coachZone ??`],
  ['a day of another year', 'b', BLOCK, `ymd.slice(0, 4) === today.slice(0, 4) ? {} :`, `ymd.length > 0 ? {} :`],
  ['a session that is over', 'b', BLOCK, `          start_at: { gte: now },\n`, ``],
  ['a session that was cancelled', 'b', BLOCK, `          status: { in: [...ROMAN_BOOKING_STATUSES] },\n`, ``],
  ['a session with another coach', 'b', BLOCK, `          coach_id: coachId,\n          client_id: clientId,\n          start_at:`, `          client_id: clientId,\n          start_at:`],
  ['whose clock is not said', 'b', BLOCK, `ownZone && coachZone && ownZone !== coachZone ?`, `ownZone === 'x' ?`],
  ['asked for reads as booked', 'b', BLOCK, `session?.status === 'requested' ?`, `session?.id === 'x' ?`],
  ['check-ins of any age', 'b', BLOCK, `addDays(today, -29)`, `addDays(today, -290)`],
  ['one floor for everybody', 't', BLOCK, `floorKcal: calorieFloorKcal(client.profile?.sex)`, `floorKcal: 1500`],
  ['the logged average is not handed on', 'b', BLOCK, `if (n > 0) loggedKcal = Math.round(perDay('calories'));`, ``],
  // the numbers
  ['the k of kcal is a thousand', 'n', NUMBERS, `'(k(?=[\\\\s\\\\u2013-]))?'`, `'(k)?'`],
  ['no rounding', 'n', NUMBERS, `* 0.02 + 1e-9`, `* 0 + 1e-9`],
  ['ten percent of rounding', 'n', NUMBERS, `* 0.02 + 1e-9`, `* 0.1 + 1e-9`],
  ['a gram is a pound', 'n', NUMBERS, `k.unit === unit && near(value, k.value)`, `near(value, k.value)`],
  ["the coach's words do not count", 'nt', NUMBERS, `written.some((n) => near(value, n))`, `written.length < 0`],
  ['a proposal is a fact', 'n', NUMBERS, `PROPOSES.test(part) || `, ``],
  ['a cut is a proposal', 'n', NUMBERS, `(?<!\\b(?:an?|the|this|that|'s)\\s)`, ``],
  ['lower is always a proposal', 'n', NUMBERS, `(?!\\s+(?:than\\b|[A-Z0-9]\\b|[Bb]ody))`, ``],
  ['calories before the number', 'n', NUMBERS, `...[...text.matchAll(UNIT_FIRST)]`, `...[...text.slice(0, 0).matchAll(UNIT_FIRST)]`],
  ['the low end of a range', 'n', NUMBERS, `...(low ? [`, `...(low === '' ? [`],
  ['an empty answer', 'n', NUMBERS, `return /\\p{L}/u.test(text)`, `return text.length >= 0`],
  // the floor, read for a coach
  ["the client's fixed reply", 'nm', CHECK, `        : coach\n          ? ROMAN_COACH_FLOOR_REPLY\n          : restateTargets(ctx, floor);`, `        : restateTargets(ctx, floor);`],
  ['a comma ends the number', 'n', CHECK, `const plain = text.replace(/(\\d),(?=\\d{3}\\b)/g, '$1');`, `const plain = text;`],
  ['a number to keep is no plan', 'n', CHECK, `if (COACH_PLAN.test(`, `if (s === '' && COACH_PLAN.test(`],
  ['a number for breakfast is one for a day', 'n', CHECK, `!MEAL_CLAUSE.test(clause) && !change)\n`, `!change)\n`],
  ['a change is one for a day', 'n', CHECK, `!MEAL_CLAUSE.test(clause) && !change)\n`, `!MEAL_CLAUSE.test(clause))\n`],
  ['a logged number is enough', 'n', CHECK, `return loggedKcal && !advice && matchesFact`, `return loggedKcal && matchesFact`],
  ['a logged number is no fact', 'nt', CHECK, `return loggedKcal && !advice && matchesFact`, `return !loggedKcal && !advice && matchesFact`],
  ['not enough is praise', 'n', CHECK, `(?<!\\bnot )\\b(keep|stay|`, `\\b(keep|stay|`],
  ['should not is an order', 'n', CHECK, `(should|could|would|can)(?! not)`, `(should|could|would|can)`],
  ['do not leave is an order', 'n', CHECK, `(?<!\\bnot )\\b(keep|hold|`, `\\b(keep|hold|`],
  // the turn
  ['the names of a question back are sent', 't', ROMAN, `if (Array.isArray(mark.about)) return ROMAN_EARLIER_CLIENT_QUESTION;`, `if (Array.isArray(mark.about)) return m.content;`],
  ['the line of code is sent again', 't', ROMAN, `if (mark.held && line > 0) return m.content.slice(0, line);`, `if (mark.held && line > 0) return m.content;`],
  ['every earlier answer is sent', 't', ROMAN, `return mark.about === about && !mark.held ? m.content : ROMAN_EARLIER_CLIENT_ANSWER;`, `return m.content;`],
  ['the owner has a roster', 't', ROMAN, `coachSide && caller.role === 'coach' && this.coachClient`, `coachSide && this.coachClient`],
  ["the send does not read the client's grant", 't', ROMAN, `sendSubject: inQuestion\n              ? clientDataSubject(inQuestion.about, 'coach', 'base', caller.id)\n              : subject,`, `sendSubject: subject,`],
  ['a grant that went ends the turn', 't', ROMAN, `heldBack = inQuestion !== null && err instanceof AiConsentRequiredException;`, `heldBack = false;`],
  ['the block stays out of the prompt', 't', ROMAN, `...(inQuestion ? { coachClient: { block: inQuestion.block.text } } : {}),`, ``],
  ['a name that is nobody is not asked for', 't', ROMAN, `...(coachTurn?.kind === 'none' ? { coachClient: 'none' as const } : {}),`, ``],
  ["the client's own earlier answer stays out", 't', ROMAN, `await this.buildContextTurns(session.id, inQuestion?.about),`, `await this.buildContextTurns(session.id),`],
  ["not the client's own floor", 't', ROMAN, `      fallbackFloorKcal: inQuestion?.block.floorKcal,\n`, ``],
  ['the check does not know the logged average', 't', ROMAN, `{ coach: { loggedKcal: inQuestion?.block.loggedKcal } }`, `{ coach: {} }`],
  ['no check of the numbers', 't', ROMAN, `inQuestion && !checked.rewritten\n`, `inQuestion && checked.text === ''\n`],
  ["the check does not know the coach's words", 't', ROMAN, `coachWords: messages.filter((m) => m.role === 'user').map((m) => m.content),`, `coachWords: [],`],
  ['no line under the reply', 't', ROMAN, `[numbers, held?.line].filter(Boolean)`, `[numbers].filter(Boolean)`],
  ['an answer without its mark', 't', ROMAN, `...(inQuestion ? { copilot: { about: inQuestion.about } } : {}),`, ``],
  ['a held answer without its mark', 't', ROMAN, `...(held?.about ? { copilot: { about: held.about, held: true as const } } : {}),`, ``],
  ['a question back goes to the model', 't', ROMAN, `if (coachTurn?.kind === 'ask') {`, `if (coachTurn?.kind === 'ask' && session.id === '') {`],
  ['a question back without its mark', 't', ROMAN, `      copilot: { about },\n`, ``],
  ['a question back under another id', 't', ROMAN, `      copilot: { about },\n      id: replyId,\n`, `      copilot: { about },\n`],
  ['held is not read', 't', MARK, `  held: z.literal(true).optional(),\n`, ``],
  ['a list of names is not read', 't', MARK, `z.union([z.string().min(1), z.array(z.string().min(1)).min(1)])`, `z.string().min(1)`],
  ['the module does not hold the service', 't', MODULE, `    RomanCoachClientService,\n`, ``],
  // the words of the prompt
  ['a client typed no instruction', 't', PROMPT, `  UNTRUSTED_TEXT_RULE,\n];`, `];`],
  ['new numbers may be worked out', 't', PROMPT, ` Do not work out new numbers from them.`, ``],
  ['a second client may be guessed', 't', PROMPT, `: if the coach names somebody who is not in that section, say that no client of that name was found and ask for the name as it stands in Clients.`, `.`],
  ['the food limits are not spoken of', 't', PROMPT, `say to ask the client first. Never call a limit harmless or gone.`, `go on.`],
  ['Needs you is not on Home', 'tm', PROMPT, `On Home, Needs you shows what needs attention today, your drafts`, `On Home your drafts`],
  ['a place not in the app, coach', 'm', PROMPT, `If a place in the app is not listed`, `If a place is not listed`],
  ['a place not in the app, client', 'm', RULES, `If a place in the app is not listed`, `If a place is not listed`],
  ['no word on the lock', 'm', RULES, ` with Reschedule and Cancel until it locks.`, ` with Reschedule and Cancel.`],
  // deletion and export
  ['a deleted client stays in the answers', 'd', ERASE, `WHERE "copilot" -> 'about' @> to_jsonb`, `WHERE "copilot" -> 'nobody' @> to_jsonb`],
  ['the deletion does not name them', 'd', ERASE, `  results.push({ model: 'RomanMessage', field: 'copilot', op: 'update', count: answers });\n`, ``],
  ['the answers are exported', 'x', EXPORT, `return storedAboutOf(copilot) ? { ...shown, content: null } : shown;`, `return shown;`],
  ['the mark is exported', 'x', EXPORT, `return storedAboutOf(copilot) ? { ...shown, content: null } : shown;`, `return storedAboutOf(copilot) ? { ...shown, copilot, content: null } : shown;`],
  ['the export does not read the mark', 'x', EXPORT, `{ select: { ...ROMAN_MESSAGE_EXPORT_SELECT, copilot: true }, orderBy: CHRONOLOGICAL }`, `{ select: ROMAN_MESSAGE_EXPORT_SELECT, orderBy: CHRONOLOGICAL }`],
];

const ONLY = BREAKS.filter(([n]) => /^(nothing undone|a name as long as it was typed)$/.test(n));
type Case = { title: string; status: string };
type Result = { cases: Case[]; note: string };
const ROOT = resolve(__dirname, '../../..');
const COPIED = ['src', 'test', 'prisma', 'docs'];
const FILES = ['package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js'];

/** A copy of the tree for each of four lines of work: a break is made in it, tested and taken back. */
function copied(): string {
  const dir = mkdtempSync(join(tmpdir(), 'break-'));
  for (const path of [...COPIED, ...FILES]) cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

async function run(dir: string, [, specs, file, from, to]: Break): Promise<Result> {
  const now = readFileSync(join(dir, file), 'utf8');
  try {
    rmSync(join(dir, 'out.json'), { force: true });
    if (now.split(from).length !== 2) return { cases: [], note: `NOT ONE PLACE ${file}: ${from}` };
    writeFileSync(join(dir, file), now.replace(from, () => to));
    const paths = [...specs].map((s) => T[s as keyof typeof T]);
    const said = await new Promise<string>((done) => {
      const args = ['--ci', '--runInBand', '--json', '--outputFile=out.json', ...paths];
      const child = spawn(process.execPath, [join(ROOT, 'node_modules/jest/bin/jest.js'), ...args], { cwd: dir, timeout: 240_000 });
      let text = '';
      child.stderr.on('data', (part) => (text += part));
      child.stdout.resume();
      child.on('close', () => done(text));
    });
    try {
      const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
      const cases: Case[] = out.testResults.flatMap((r: { assertionResults: Case[] }) => r.assertionResults);
      const loaded = out.testResults.every((r: { assertionResults: Case[] }) => r.assertionResults.length > 0);
      return { cases, note: loaded ? '' : `NOT LOADED ${said.slice(0, 600)}` };
    } catch {
      return { cases: [], note: `NO RESULT ${said.slice(-600)}` };
    }
  } finally {
    writeFileSync(join(dir, file), now);
  }
}

describe('each part undone alone', () => {
  const results = new Map<string, Result>();
  beforeAll(async () => {
    const waiting = [...ONLY];
    const lane = async () => {
      const dir = copied();
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const result = await run(dir, next);
        results.set(next[0], result);
        const red = result.cases.filter((c) => c.status === 'failed');
        const first = red[0] ? ` | ${red[0].title.slice(0, 110)}` : '';
        process.stdout.write(`\n● BREAK ${next[0]}: ${red.length} of ${result.cases.length} red ${result.note}${first}\n`);
      }
    };
    await Promise.all([lane(), lane(), lane(), lane()]);
  }, 22 * 60_000);

  it.each(ONLY)('%s', (name, _specs, _file, from, to) => {
    const { cases, note } = results.get(name) ?? { cases: [], note: 'NOT RUN' };
    expect(note).toBe('');
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (from === to) expect(red).toEqual([]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
