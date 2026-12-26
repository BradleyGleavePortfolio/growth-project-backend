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
  o: 'test/roman/coach-client/btest-lo-1438-r1.spec.ts',
  l: 'test/roman/coach-client/btest-ls-1438-r1.spec.ts',
};
type Break = [name: string, specs: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['nothing undone', 'fbntmol', FINDER, `const NO_FIT`, `const NO_FIT`],
  // 1, 2, 4: who is meant
  ['everyday words are names', 'f', FINDER, `if (!bare && everyday &&`, `if (!bare && false &&`],
  ['Hey Roman is a client', 'f', FINDER, ` || (n > 1 && NEVER_ALONE.has(word))`, ``],
  ['no words of the gym', 'o', FINDER, `'smith hill hills wall walls bell ball grant park parks chin shin cross press`, `'press`],
  ['no days and seasons', 'o', FINDER, `  ...CALENDAR,\n  ...words(\n    'will mark`, `  ...words(\n    'will mark`],
  ['fixed terms are looked at', 'fo', FINDER, `text.replace(FIXED_TERMS, (term) => '|'.repeat(term.length))`, `text`],
  ['a day with a capital letter is a client', 'f', FINDER, `(CALENDAR.has(word) && (A_TIME.test(before) || DATED.test(message.slice(end))))`, `false`],
  ['a time before a day says nothing', 'f', FINDER, `(A_TIME.test(before) || DATED.test(message.slice(end)))`, `DATED.test(message.slice(end))`],
  ['a date behind a month says nothing', 'f', FINDER, `(A_TIME.test(before) || DATED.test(message.slice(end)))`, `A_TIME.test(before)`],
  ['the Smith is a client', 'f', FINDER, `      A_THING.test(before) ||\n`, ``],
  ['30 min is a client', 'f', FINDER, `  if (/^(?:min|cal)$/.test(word) && /^(?:\\d|many$)/.test(said[at - 1]?.word ?? '')) return NO_FIT;\n`, ``],
  ['the only word is no name', 'f', FINDER, `(said.length === 1 && letters && !SMALL_WORDS.has(word))`, `false`],
  ['a small word alone is a name', 'f', FINDER, `said.length === 1 && letters && !SMALL_WORDS.has(word)`, `said.length === 1 && letters`],
  ['a letter alone is a name', 'f', FINDER, `said.length === 1 && letters && `, `said.length === 1 && `],
  ["a name with 's is no name", 'f', FINDER, `((upper && !starts) || (owned && !SMALL_WORDS.has(word)))`, `upper && !starts`],
  ["how's is a name", 'f', FINDER, `(owned && !SMALL_WORDS.has(word))`, `owned`],
  ['shouting is a capital letter', 'f', FINDER, `const upper = !shouted &&`, `const upper =`],
  ['a title is no shouting', 'f', FINDER, `(found.length > 3 && found.every(([w]) => /^[\\p{Lu}\\p{N}]/u.test(w)))`, `false`],
  ['the start of a sentence is a name', 'f', FINDER, `(upper && !starts)`, `upper`],
  ['nobody is somebody else', 'f', FINDER, `  if (isSomebodyElse(names, said, at, !first)) return NO_FIT;\n`, ``],
  ['only the word before', 'f', FINDER, `(!!after?.joined && other(after) && !NO_NAME.has(after.word) && !WEEKDAYS.includes(after.word))`, `false`],
  ['only the word behind', 'f', FINDER, `(said[at].joined &&\n      other(before) &&`, `(false &&\n      other(before) &&`],
  ['Review Sarah is somebody else', 'f', FINDER, `(!before.starts || last) &&`, `true &&`],
  ['Tom Kim at the start is Sarah Kim', 'f', FINDER, `(!before.starts || last) &&`, `!before.starts &&`],
  ['Is Kim is somebody else', 'f', FINDER, `!NO_NAME.has(before.word) &&`, `true &&`],
  ['On Monday Sarah is somebody else', 'f', FINDER, `!CALENDAR.has(before.word)) ||`, `true) ||`],
  ['Sarah Monday is somebody else', 'f', FINDER, ` && !WEEKDAYS.includes(after.word))`, `)`],
  ['Sarah OK is somebody else', 'f', FINDER, `const capital = upper && /^.$|\\p{Ll}/u.test(m[0]);`, `const capital = upper;`],
  ['the own other half is somebody else', 'f', FINDER, `!names.some((w) => w === s.word || (s.word.length === 1 && w.startsWith(s.word)))`, `!names.some((w) => s.word.length === 1 && w.startsWith(s.word))`],
  ['the own first letter is somebody else', 'f', FINDER, `w === s.word || (s.word.length === 1 && w.startsWith(s.word))`, `w === s.word`],
  ["the end of a name is not seen", 'f', FINDER, `i > 0 && !owned && /^(?: +|-)$/.test(gap)`, `i > 0 && /^(?: +|-)$/.test(gap)`],
  ['a full stop joins', 'f', FINDER, `/^(?: +|-)$/.test(gap)`, `gap.length > 0`],
  ['accents count', 'f', FINDER, `.replace(/[\\p{M}'\\u2019]/gu, '')`, ``],
  ["the ending 's stays", 'f', FINDER, `fold(m[0].replace(/['\\u2019]s$/i, ''))`, `fold(m[0])`],
  ['not the longest match', 'f', FINDER, `who = fit.rank > best.rank ? [client] : [...who, client];`, `who = [...who, client];`],
  ['first and middle name fit like a first name', 'f', FINDER, `return { rank: FULL + k,`, `return { rank: 2,`],
  ['no first with last around a middle name', 'f', FINDER, `if (n > 2 && stands(`, `if (false && stands(`],
  ['no bare answer', 'f', FINDER, `const answers = asked && said.length <= 2;`, `const answers = false;`],
  ['a name of one letter counts', 'f', FINDER, `EVERYDAY_NAMES.has(word) || !letters`, `EVERYDAY_NAMES.has(word)`],
  ['no last name', 'f', FINDER, `return { rank: 1, called: [parts[n - 1]] };`, `return NO_FIT;`],
  // 3: a full name wins
  ['half a name is full', 't', FINDER, `const full = hits.some((h) => h.full && idsOf(h) === idsOf(only));`, `const full = true;`],
  ['no name is full', 't', FINDER, `const full = hits.some((h) => h.full && idsOf(h) === idsOf(only));`, `const full = false;`],
  ['the two that were asked about win', 't', TURNS, `answer.kind === 'one' && !full ? answer`, `answer.kind === 'one' ? answer`],
  ['the answer to a question back is looked for everywhere', 't', TURNS, `Array.isArray(about) ? roster.filter((c) => about.includes(c.id)) : []`, `[]`],
  // 11: what came back within the turn, and each filter on the client
  ['AI help that came back is taken', 't', TURNS, `      !heldBack &&\n`, ``],
  ['the alert of any client', 'b', BLOCK, `          client_id: clientId,\n          coach_id: coachId,\n          alert_type:`, `          coach_id: coachId,\n          alert_type:`],
  ['the fortnight of any client', 'b', BLOCK, `              client_id: clientId,\n              scheduled_for:`, `              scheduled_for:`],
  ['the last workout of any client', 'b', BLOCK, `where: { client_id: clientId, completed_at: { not: null } },`, `where: { completed_at: { not: null } },`],
  ['the own workout of any client', 'b', BLOCK, `where: { user_id: clientId, date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { created_at`, `where: { date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { created_at`],
  ['the next workout of any client', 'b', BLOCK, `where: openFromToday(clientId, today, todayFrom),`, `where: { ...openFromToday(clientId, today, todayFrom), client_id: undefined },`],
  ['the food of any client', 'b', BLOCK, `              user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -6))`, `              date: { gte: dateOnly(addDays(today, -6))`],
  ['the target of any client', 'b', BLOCK, `where: { client_id: clientId, archived_at: null,`, `where: { archived_at: null,`],
  ['the weights of any client', 'b', BLOCK, `where: { user_id: clientId, date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { logged_at`, `where: { date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { logged_at`],
  ['the check-ins of any client', 'b', BLOCK, `              user_id: clientId,\n              date: { gte: dateOnly(addDays(today, -29))`, `              date: { gte: dateOnly(addDays(today, -29))`],
  ['the session of any client', 'b', BLOCK, `          coach_id: coachId,\n          client_id: clientId,\n          start_at:`, `          coach_id: coachId,\n          start_at:`],
  // 10: the later of the two
  ['a workout without a plan is not told', 'bo', BLOCK, `const byThemselves = own && ymd(own.date) > lastDone ? own : null;`, `const byThemselves = false as boolean ? own : null;`],
  ['a workout without a plan always wins', 'b', BLOCK, `own && ymd(own.date) > lastDone ? own`, `own ? own`],
  ['on the same day it wins', 'b', BLOCK, `ymd(own.date) > lastDone`, `ymd(own.date) >= lastDone`],
  ['a workout of tomorrow', 'b', BLOCK, `where: { user_id: clientId, date: { lte: dateOnly(today) } },\n            orderBy: [{ date: 'desc' }, { created_at`, `where: { user_id: clientId },\n            orderBy: [{ date: 'desc' }, { created_at`],
  ["the title of a plan is told as the client's word", 'b', BLOCK, `o.exercises.length > 0 || `, ``],
  ["the name is told without the coach's grant", 'b', BLOCK, `!mayTell(client.coach_id) || `, ``],
  ["the grant of the client's coach is not asked", 'b', BLOCK, `, own && client.coach_id];`, `];`],
  ['the name of a routine has no fence', 'b', BLOCK, `fenced(cut(oneLine(o.workout_name), 60))`, `cut(oneLine(o.workout_name), 60)`],
  ['a workout with an empty name', 'b', BLOCK, ` || !oneLine(o.workout_name)`, ``],
  // 6, 7, 8: the numbers
  ['the first number of a pair', 'nl', NUMBERS, `const first = low ? [`, `const first = low === '' ? [`],
  ['a pair with of', 'l', NUMBERS, `(?:to|or|of|out of|vs`, `(?:to|or|vs`],
  ['a pair with a slash', 'l', NUMBERS, `[-\\\\u2013\\\\u2014/]|`, `[-\\\\u2013\\\\u2014]|`],
  ['a pair in brackets', 'n', NUMBERS, `|\\\\((?:out of )?|`, `|`],
  ['a pair with a target', 'n', NUMBERS, '(?:(?:daily|current|set) )?(?:${GOAL}(?:,|:| of| is| was)? ?)?', '(?:(?:daily|current|set) )?'],
  ['a pair behind between', 'n', NUMBERS, `    .replace(/\\bbetween ([\\d.,]+k?) and (?=\\d)/gi, '$1 to ')`, ``],
  ['a day of the month is a weight', 'n', NUMBERS, `    .replace(DATE, 'that day')\n`, ``],
  ['a weight is a day of the month', 'n', NUMBERS, '| ?(?:${UNITS.join(\'|\')})(?![\\\\p{L}\\\\p{N}])', ''],
  ['3 of 5 is a first number', 'n', NUMBERS, `(?:(?<!\\\\bof |/)(`, `(?:(`],
  ['the k stands for both', 'n', NUMBERS, `lowK ?? (valueOf(low) < 100 ? highK : undefined)`, `lowK ?? highK`],
  ['an amount per kilogram is a fact', 'no', NUMBERS, `if (RULE_AFTER.test(plain.slice(at + all.length)) || RULE_BEFORE`, `if (RULE_BEFORE`],
  ['per meal, 30 g is a fact', 'n', NUMBERS, ` || RULE_BEFORE.test(plain.slice(0, at))`, ``],
  ['a proposal frees the whole sentence', 'n', NUMBERS, `return [sentence.slice(0, at), reason`, `return ['', reason`],
  ['a proposal frees its reason', 'n', NUMBERS, `reason < 0 ? '' : sentence.slice(at + reason)`, `''`],
  ['as a start is a reason', 'n', NUMBERS, `(?! (?:an?|much|little|many|few|low|high|well)\\b)`, ``],
  ['a proposal is a fact', 'n', NUMBERS, `if (at === undefined) return [sentence];`, `if (sentence) return [sentence];`],
  ['a cut is a proposal', 'n', NUMBERS, `(?<!\\b(?:an?|the|this|that|'s)\\s)`, ``],
  ['lower is always a proposal', 'n', NUMBERS, `(?!\\s+(?:than\\b|[A-Z0-9]\\b|[Bb]ody))`, ``],
  ['a heading stays alone', 'n', NUMBERS, `(!itsOwn || HEADING.test(left.part))) stay[i] = false;`, `(!itsOwn || HEADING.test(left.part))) stay[i] = true;`],
  ['a heading goes with its first line', 'n', NUMBERS, `if (next && !next.stays && (!itsOwn || HEADING.test(left.part)))`, `if (next && !next.stays)`],
  ['a heading over the next heading stays', 'n', NUMBERS, `(!itsOwn || HEADING.test(left.part))`, `!itsOwn`],
  ['a heading stays over what is not its own', 'n', NUMBERS, `const itsOwn = left && LIST_ITEM.test(next?.part ?? '') === LIST_ITEM.test(left.part);`, `const itsOwn = left;`],
  ['no kilocalories', 'n', NUMBERS, `calories?|kilocalories? g`, `calories? g`],
  ['kilocalories before the number', 'n', NUMBERS, `(kcal|calories|kilocalories)`, `(kcal|calories)`],
  ['numbers in words are not read', 'n', NUMBERS, `    .replace(IN_WORDS, (said) => String(valueOfWords(said)))\n`, ``],
  ['and a half is not read', 'n', NUMBERS, `    .replace(/(\\d) and a half\\b/gi, '$1.5')\n`, ``],
  ['one point four is not read', 'n', NUMBERS, `    .replace(/(\\d) point (\\d)/gi, '$1.$2')`, ``],
  ["words of the coach in words", 'n', NUMBERS, `[...inDigits(words).matchAll(`, `[...words.matchAll(`],
  ['the end of a sentence behind Dec.', 'n', NUMBERS, `|Oct|Nov|Dec)\\.)(?=\\s)`, `|Oct|Nov)\\.)(?=\\s)`],
  ['calories before the number, all', 'n', NUMBERS, `return [...paired, ...unitFirst];`, `return paired;`],
  ['ten percent of rounding', 'n', NUMBERS, `* 0.02 + 1e-9`, `* 0.1 + 1e-9`],
  ['a gram is a pound', 'n', NUMBERS, `k.unit === unit && near(value, k.value)`, `near(value, k.value)`],
  ['the k of kcal is a thousand', 'n', NUMBERS, `'(k(?=[\\\\s\\\\u2013/-]))?'`, `'(k)?'`],
  // 5, 9: the floor
  ['a comma ends the number', 'n', CHECK, `    .replace(/(\\d),(?=\\d{3}\\b)/g, '$1')\n    .replace(/\\bkilo`, `    .replace(/\\bkilo`],
  ['kilocalories pass', 'n', CHECK, `    .replace(/\\bkilocalories?\\b/gi, 'kcal')\n`, ``],
  ['the lowest of between', 'n', CHECK, `    .replace(/\\bbetween (\\d+) and (?=\\d)/gi, '$1 to ')`, ``],
  ['numbers in words pass', 'n', CHECK, `const plain = inDigits(text)`, `const plain = text`],
  ['with ends the clause', 'n', CHECK, `clauseSpanAt(s.replace(/\\bwith\\b/gi, 'near'), at)`, `clauseSpanAt(s, at)`],
  ['in three meals is a meal', 'n', CHECK, `clause.replace(/\\b(?:in|over|across) (?:\\w+ )?meals\\b/gi, '')`, `clause`],
  ['a number for breakfast is one for a day', 'n', CHECK, `if (meal || KCAL_DELTA_AFTER`, `if (KCAL_DELTA_AFTER`],
  ['a change is one for a day', 'n', CHECK, `if (meal || KCAL_DELTA_AFTER.test(after) || KCAL_DELTA_BEFORE.test(before)) return hit;`, `if (meal || KCAL_DELTA_BEFORE.test(before)) return hit;`],
  ['by 200 kcal is one for a day', 'n', CHECK, `return 'a change';`, `return hit;`],
  ['where a raise starts is a plan', 'n', CHECK, `return 'a start';`, `return hit;`],
  ['from 1,050 to is the lowest', 'n', CHECK, `(?<!\\bfrom )\\b(\\d{3,5}) ?(?:-|to|or) $`, `\\b(\\d{3,5}) ?(?:-|to|or) $`],
  ['the low end of a plan', 'n', CHECK, 'should eat ${lowest} kcal a day', 'should eat ${n} kcal a day'],
  ['do not leave is an order', 'n', CHECK, `const against = COACH_AGAINST.test(before);`, `const against = false;`],
  ['said behind the number is not read', 'n', CHECK, `CONDEMNED.test(after) || against`, `against`],
  ['a question is a warning', 'n', CHECK, `!/\\?\\W*$/.test(s) &&`, `true &&`],
  ['too low is no warning', 'n', CHECK, `clause.search(TOO_LITTLE) >= 0 ||`, ``],
  ['more than is no warning', 'n', CHECK, `(logged && /\\bmore than(?: the)? $/i.test(before))`, `false`],
  ['what was logged is no fact', 'nl', CHECK, `(LOGGED.test(clause) || (LOGGED.test(s) &&`, `(false && (LOGGED.test(s) &&`],
  ['what was logged stands only in the clause', 'nl', CHECK, `(LOGGED.test(s) && !/\\b(?:so|then|now|instead)\\b/i.test(s))`, `false`],
  ['so it is stays a fact', 'n', CHECK, `(LOGGED.test(s) && !/\\b(?:so|then|now|instead)\\b/i.test(s))`, `LOGGED.test(s)`],
  ['the other number of a comparison is a plan', 'n', CHECK, `from <= at - start && at - start < from + part.length ? part : ' '`, `part`],
  ['a target of too little is a plan', 'n', CHECK, `.replace(condemned ? GOAL_NOUN : /$^/, ' ')`, `.replace(/$^/, ' ')`],
  ['an order is no plan', 'n', CHECK, `(COACH_ORDER.test(before) || COACH_PLAN.test(rest))`, `COACH_PLAN.test(rest)`],
  ['an order with the number that was logged', 'n', CHECK, `|same|current|logged))* $`, `))* $`],
  ['as low as is a reason', 'n', NUMBERS, `(?<!\\bas \\w+ )as`, `as`],
  ['the words of a plan', 'nl', CHECK, `COACH_ORDER.test(before) || COACH_PLAN.test(rest)`, `COACH_ORDER.test(before)`],
  ['so continue is not read', 'n', CHECK, `!planned && !ENDORSED.test(after)) return`, `!planned) return`],
  ['a target behind the number', 'n', CHECK, ` || GOAL_BEHIND.test(after);`, `;`],
  ['a number of a day without a word', 'n', CHECK, `ENDORSED.test(after) || (wholeDay && logged);`, `ENDORSED.test(after);`],
  ['why not is a no', 'n', CHECK, `(?<!(?<!\\\\bwhy )\\\\bnot )`, `(?<!\\\\bnot )`],
  ['the page of a client nobody asked about', 'tm', CHECK, `coach.loggedKcal === undefined`, `coach.loggedKcal === 0`],
  ['the page of the client in question', 'nm', CHECK, `coach.loggedKcal === undefined`, `!coach.loggedKcal`],
  // 7: the frame
  ['a general question is about the client', 't', PROMPT, ` A question that is not about this client (programming, food or running the practice in general) is answered as if the section were not there: do not bring the client into it.`, ``],
  ['what was eaten is not said to be logged', 't', PROMPT, ` Say of what the client ate that it was logged.`, ``],
  ['a new number anywhere', 't', PROMPT, ` A suggestion may name a new number only behind the words "You could" or "Try".`, ``],
  ['the full name is not asked for', 't', PROMPT, `'If the coach names a client here, say that no client of that name was found and ask for the full name`, `'If the coach names a client here, say that no client of that name was found and ask for the name`],
];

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
    const waiting = [...BREAKS];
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

  it.each(BREAKS)('%s', (name, _specs, _file, from, to) => {
    const { cases, note } = results.get(name) ?? { cases: [], note: 'NOT RUN' };
    expect(note).toBe('');
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (from === to) expect(red).toEqual([]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
