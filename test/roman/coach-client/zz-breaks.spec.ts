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
  a: 'test/roman/coach-client/answers.spec.ts',
  r: 'test/roman/coach-client/btest-lo-1438-r3.spec.ts',
};
type Break = [name: string, specs: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['nothing undone', 'fbntmolar', FINDER, `const NO_FIT`, `const NO_FIT`],
  // round 3: the three edits of B1, and the rule in the frame
  ['any number told as eaten passes', 'r', CHECK, `      const wholeDay = WHOLE_DAY.test(clause)`, `      if (told && !planned) return hit;\n      const wholeDay = WHOLE_DAY.test(clause)`],
  ['over behind it is a change', 'r', CHECK, `short|above|(?:under|below)(?! (?:the`, `short|above|(?:over|under|below)(?! (?:the`],
  ['burn and active reach far', 'r', CHECK, `(?:gap|difference|shortfall)\\\\b[^,;]*|`, `(?:gap|difference|shortfall|burn|active)\\\\b[^,;]*|`],
  ['no floor rule in the frame', 't', PROMPT, `Never suggest or agree to a daily number of calories`, `Never mind a daily number of calories`],
  ['the frame has another floor', 't', RULES, `export const ROMAN_FLOOR_WORDS =\n  '1,200`, `export const ROMAN_FLOOR_WORDS =\n  '1,000`],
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
  ['the first number of a pair', 'nal', NUMBERS, `const first = low ? [`, `const first = low === '' ? [`],
  ['a pair with of', 'l', NUMBERS, `(?:to|or|of|out of|vs`, `(?:to|or|vs`],
  ['a pair with a slash', 'l', NUMBERS, `[-\\\\u2013\\\\u2014/]|`, `[-\\\\u2013\\\\u2014]|`],
  ['a pair in brackets', 'na', NUMBERS, `|\\\\((?:out of )?|`, `|`],
  ['a pair with a target', 'na', NUMBERS, '(?:(?:daily|current|set) )?(?:${GOAL}(?:,|:| of| is| was)? ?)?', '(?:(?:daily|current|set) )?'],
  ['a pair behind between', 'na', NUMBERS, `    .replace(/\\bbetween ([\\d.,]+k?) and (?=\\d)/gi, '$1 to ')`, ``],
  ['a day of the month is a weight', 'na', NUMBERS, `    .replace(DATE, 'that day')\n`, ``],
  ['a weight is a day of the month', 'na', NUMBERS, '| ?(?:${UNITS.join(\'|\')})(?![\\\\p{L}\\\\p{N}])', ''],
  ['3 of 5 is a first number', 'na', NUMBERS, `(?:(?<!\\\\bof |/)(`, `(?:(`],
  ['the k stands for both', 'na', NUMBERS, `lowK ?? (valueOf(low) < 100 ? highK : undefined)`, `lowK ?? highK`],
  ['as a start is a reason', 'na', NUMBERS, `(?! (?:an?|much|little|many|few|low|high|well)\\b)`, ``],
  // Round 2, the finder: point 5 and 6
  ['nobody is somebody else', 'f', FINDER, `if (!(asked && opened) && isSomebodyElse(names, said, at, !first)) return NO_FIT;`, ``],
  ['no answer in a sentence', 'f', FINDER, `const answers = asked && (said.length <= 2 || opened);`, `const answers = asked && said.length <= 2;`],
  ['no bare answer', 'f', FINDER, `const answers = asked && (said.length <= 2 || opened);`, `const answers = asked && opened;`],
  ['any words may open an answer', 'f', FINDER, `said.slice(0, at).every((s) => OPENS.has(s.word))`, `said.length > 0`],
  ['an answer goes on behind the name', 'f', FINDER, `(said[at].ends || CLOSES.has(said[at + 1]?.word))`, `said.length > 0`],
  ['nothing may close an answer', 'f', FINDER, ` || CLOSES.has(said[at + 1]?.word)`, ``],
  ['a mark does not close an answer', 'f', FINDER, `(said[at].ends || CLOSES`, `(CLOSES`],
  ['Sorry Bell is somebody else', 'f', FINDER, `!(asked && opened) && isSomebodyElse`, `isSomebodyElse`],
  ['the Smith terms of round 2', 'f', FINDER, `|row|press|lunge|deadlift|split squat|hip thrust|calf raise|bar|incline)`, `)`],
  ['Black Friday is a client', 'f', FINDER, `|black friday`, ``],
  ['any chance of is a client', 'f', FINDER, `|any chance of`, ``],
  ['the workout logged without the right', 'b', BLOCK, `      workouts\n        ? prisma.workoutSession.findFirst({`, `      clientId\n        ? prisma.workoutSession.findFirst({`],
  // Round 2, the numbers: points 2, 3 and 4
  ['an amount per kilogram is a fact', 'na', NUMBERS, `if (RULE_AFTER.test(after) || RULE_BEFORE`, `if (RULE_BEFORE`],
  ['per meal, 30 g is a fact', 'na', NUMBERS, ` || RULE_BEFORE.test(before)`, ``],
  ['a rule frees the client too', 'na', NUMBERS, `  if (client.test(plain)) return true;\n`, ``],
  ['a proposal frees the whole sentence', 'na', NUMBERS, `const proposed = at >= from && at < to;`, `const proposed = at < to;`],
  ['a proposal frees its reason', 'na', NUMBERS, `const proposed = at >= from && at < to;`, `const proposed = at >= from;`],
  ['a proposal is a fact', 'na', NUMBERS, `const proposed = at >= from && at < to;`, `const proposed = at < 0;`],
  ['a fact behind a proposal goes', 'na', NUMBERS, `if (proposed) return told || LABEL.test(before) || (THE.test(before) && !A_TOOL.test(after));`, `if (proposed) return false;`],
  ['a label behind a proposal goes', 'na', NUMBERS, `told || LABEL.test(before) ||`, `told ||`],
  ['the 5 hours behind a proposal goes', 'na', NUMBERS, ` || (THE.test(before) && !A_TOOL.test(after))`, ``],
  ['the name behind a proposal says nothing', 'na', NUMBERS, `(client.test(part) && DOES.test(part)) || NOW_AT`, `NOW_AT`],
  ['from 100 to 130 g goes', 'na', NUMBERS, ` || NOW_AT.test(before)`, ``],
  ['until and once are facts', 'na', NUMBERS, `    !/\\b(?:if|once|until|unless|so)\\b/i.test(part) &&\n`, ``],
  ['the whole proposal tells', 'na', NUMBERS, `const part = proposed ? parts[parts.length - 1] : before;`, `const part = before;`],
  ['words behind the number tell nothing', 'na', NUMBERS, ` || WAS_BEHIND.test(after)`, ``],
  ['words before the number tell nothing', 'na', NUMBERS, `(WAS.test(part) || WAS_BEHIND`, `(WAS_BEHIND`],
  ['weight is tells nothing', 'na', NUMBERS, `if (told || (IS.test(before) && !forPeople)) return true;`, `if (told) return true;`],
  ['people in general are no rule', 'na', NUMBERS, `generally || people || forPeople || rule`, `generally || forPeople || rule`],
  ['for most people is no rule', 'na', NUMBERS, `generally || people || forPeople || rule`, `generally || people || rule`],
  ['a general question is one about the client', 'na', NUMBERS, `generally || people || forPeople || rule`, `people || forPeople || rule`],
  ['words of a rule are none', 'na', NUMBERS, `const rule = RULE.test(plain) || `, `const rule = `],
  ['a lunch is the client', 'na', NUMBERS, `RULE.test(plain) || A_THING.test(plain) ||`, `RULE.test(plain) ||`],
  ['percent of the load is a fact', 'na', NUMBERS, ` || OF_A_LOAD.test(after);`, `;`],
  ['like most people is people', 'na', NUMBERS, `PEOPLE.test(part.replace(COMPARED, ' '))`, `PEOPLE.test(part)`],
  ['a question with she is general', 'na', NUMBERS, `    !POINTS.test(asked) &&\n`, ``],
  ['a question with the name is general', 'na', NUMBERS, `findCoachClient([{ id: name, name }], asked).kind === 'nobody' &&`, `asked !== '' &&`],
  ['how do I is no general question', 'na', NUMBERS, `(PEOPLE.test(asked) || (HOW.test(asked) && !OF_NOW.test(asked)))`, `PEOPLE.test(asked)`],
  ['someone is no general question', 'na', NUMBERS, `(PEOPLE.test(asked) || (HOW.test(asked) && !OF_NOW.test(asked)))`, `HOW.test(asked) && !OF_NOW.test(asked)`],
  ['how much last week is general', 'na', NUMBERS, `(HOW.test(asked) && !OF_NOW.test(asked))`, `HOW.test(asked)`],
  ['an order is no proposal', 'na', NUMBERS, `ORDER.test(sentence) ? 0 : `, ``],
  ['was lower is a proposal', 'na', NUMBERS, '${DO}(?:[Tt]ry', '(?:[Tt]ry'],
  ['no kilocalories', 'na', NUMBERS, `calories?|kilocalories?;g`, `calories?;g`],
  ['ten percent of rounding', 'na', NUMBERS, `* 0.02;`, `* 0.1;`],
  ['two percent of a weight', 'na', NUMBERS, `  if (known < 40 || (unit !== POUNDS && unit !== KILOS)) return`, `  if (known > 0) return`],
  ['about 150 lb is not 151.2', 'na', NUMBERS, `  if (said && value % 5 === 0) return off <= 2.5;\n`, ``],
  ['about is not needed for 150', 'na', NUMBERS, `said && value % 5 === 0`, `value % 5 === 0`],
  ['half a kilo', 'na', NUMBERS, `(unit === KILOS && !said ? 0.25 : 0.5)`, `0.5`],
  ['about 69 kg is not 68.5', 'na', NUMBERS, `(unit === KILOS && !said ? 0.25 : 0.5)`, `(unit === KILOS ? 0.25 : 0.5)`],
  ['a gram is a pound', 'na', NUMBERS, `k.unit === amount.unit && near(amount, k.value)`, `near(amount, k.value)`],
  ['1 640 kcal is 640', 'na', NUMBERS, `    .replace(/\\b(\\d)[ .\\u00a0\\u202f'](?=\\d{3} ?(?:kcal|cal|kilocal))/gi, '$1')\n`, ``],
  // Round 2, the calorie floor: point 1
  ['kilocalories pass', 'na', CHECK, `(?:k|kilo)?cal(?:orie)?s?`, `k?cal(?:orie)?s?`],
  ['1.1k passes', 'na', CHECK, `      String(Math.round(Number(n) * 1000)),`, `      String(n),`],
  ['a number without a unit passes', 'na', CHECK, '(isFood(s, n) ? `${n} kcal` : n)', 'n'],
  ['steps are kcal', 'na', CHECK, ` && !/\\bsteps?\\b/i.test(s)`, ``],
  ['the logged number without a unit passes', 'na', CHECK, `(!!loggedKcal && matchesFact(toNumber(n), [loggedKcal]))`, `false`],
  ['a number needs a day', 'na', CHECK, `(inQuestion && big) || `, ``],
  ['any sentence without a client is a plan', 'na', CHECK, `(inQuestion && big)`, `big`],
  ['in three meals is a meal', 'na', CHECK, `clause.replace(/\\b(?:in|into|over|across) (?:\\w+ )?meals\\b/gi, '')`, `clause`],
  ['a number for breakfast is one for a day', 'na', CHECK, `if (meal) return`, `if (false) return`],
  ['a dinner of 700 kcal is one for a day', 'na', CHECK, `BIG_MEAL_AFTER.test(after) || BIG_MEAL_BEFORE.test(before)`, `BIG_MEAL_AFTER.test(after)`],
  ['a 700 kcal lunch is one for a day', 'na', CHECK, `BIG_MEAL_AFTER.test(after) || BIG_MEAL_BEFORE.test(before)`, `BIG_MEAL_BEFORE.test(before)`],
  ['any meal word frees a big number', 'na', CHECK, `const big = n >= 600;`, `const big = n >= 60000;`],
  ['a 300 kcal snack is refused', 'na', CHECK, `? 'a meal' : hit;`, `? hit : hit;`],
  ['a change behind the number is one for a day', 'na', CHECK, `PART_AFTER.test(after) || PART_BEFORE`, `PART_BEFORE`],
  ['a change before the number is one for a day', 'na', CHECK, `PART_AFTER.test(after) || PART_BEFORE.test(before)`, `PART_AFTER.test(after)`],
  ['add 300 to the logged number is no sum', 'na', CHECK, `if (sum > n) return`, `if (sum < n) return`],
  ['from 1,050 to is the lowest', 'na', CHECK, `const LOW_END = /(?<!\\bfrom )`, `const LOW_END = /`],
  ['the low end of a plan', 'na', CHECK, 'plan ? `. Eat ${lowest} kcal', 'plan ? `. Eat ${n} kcal'],
  ['a question is a warning', 'na', CHECK, `little && !/\\?\\W*$/.test(s)`, `little`],
  ['too low is no warning', 'na', CHECK, `condemned || clause.search(TOO_LITTLE) >= 0 ||`, `condemned ||`],
  ['said behind the number is not read', 'na', CHECK, `const condemned = CONDEMNED.test(after) || against;`, `const condemned = against;`],
  ['worry is no warning', 'na', CHECK, ` || (logged && CONCERN.test(s))`, ``],
  ['what was logged is no fact', 'na', CHECK, `        LOGGED.test(clause) ||\n`, ``],
  ['what was logged stands only in the clause', 'na', CHECK, `(LOGGED.test(s) || toNumber`, `(toNumber`],
  ['a higher target behind it is no fact', 'na', CHECK, `(LOGGED.test(s) || toNumber(target?.[1] ?? target?.[2] ?? '0') > n)`, `LOGGED.test(s)`],
  ['so it is stays a fact', 'na', CHECK, `!/\\b(?:so|then|now|instead)\\b/i.test(s) &&`, `true &&`],
  ['the other number of a comparison is a plan', 'na', CHECK, `part.includes(hit) ? part : ' '`, `part`],
  ['a target of too little is a plan too', 'na', CHECK, `        .replace(TOO_LITTLE, ' ')\n`, ``],
  ['could ask is a plan', 'na', CHECK, `\n        .replace(TO_RAISE_IT, ' ')`, ``],
  ['could talk about it first: is a plan', 'na', CHECK, `condemned || LOGGED.test(last) ? last : clause`, `clause`],
  ['so continue is not read', 'na', CHECK, `const good = (behind: string) => ENDORSED.test(behind) || `, `const good = (behind: string) => `],
  ['which is on plan is not read', 'na', CHECK, `ENDORSED.test(behind) || TAKEN_FOR_GOOD.test(behind)`, `ENDORSED.test(behind)`],
  ['the next sentence is not read', 'na', CHECK, `good(after) || good(next)`, `good(after)`],
  ['any next sentence is read', 'na', CHECK, `SPEAKS_ON.test(sentences[i + 1] ?? '') ? sentences[i + 1] : ''`, `sentences[i + 1] ?? ''`],
  ['praise before a colon is not read', 'na', CHECK, `ENDORSED.test(lead) || good(after)`, `good(after)`],
  ['1,100 kcal days are no days', 'na', CHECK, `WHOLE_DAY.test(clause) || DAY_BEHIND.test(after)`, `WHOLE_DAY.test(clause)`],
  ['a heading stays alone', 'na', NUMBERS, `(!itsOwn || HEADING.test(left.part))) stay[i] = false;`, `(!itsOwn || HEADING.test(left.part))) stay[i] = true;`],
  ['a heading goes with its first line', 'na', NUMBERS, `if (next && !next.stays && (!itsOwn || HEADING.test(left.part)))`, `if (next && !next.stays)`],
  ['a heading over the next heading stays', 'na', NUMBERS, `(!itsOwn || HEADING.test(left.part))`, `!itsOwn`],
  ['a heading stays over what is not its own', 'na', NUMBERS, `const itsOwn = left && LIST_ITEM.test(next?.part ?? '') === LIST_ITEM.test(left.part);`, `const itsOwn = left;`],
  ['kilocalories before the number', 'na', NUMBERS, `(kcal|calories|kilocalories)`, `(kcal|calories)`],
  ['numbers in words are not read', 'na', NUMBERS, `    .replace(IN_WORDS, (said) => String(valueOfWords(said)))\n`, ``],
  ['and a half is not read', 'na', NUMBERS, `    .replace(/(\\d) and a half\\b/gi, '$1.5')\n`, ``],
  ['one point four is not read', 'na', NUMBERS, `    .replace(/(\\d) point (\\d)/gi, '$1.$2')`, ``],
  ["words of the coach in words", 'na', NUMBERS, `[...inDigits(words).matchAll(`, `[...words.matchAll(`],
  ['the end of a sentence behind Dec.', 'na', NUMBERS, `|Oct|Nov|Dec)\\.)(?=\\s)`, `|Oct|Nov)\\.)(?=\\s)`],
  ['calories before the number, all', 'na', NUMBERS, `return [...paired, ...unitFirst];`, `return paired;`],
  ['the k of kcal is a thousand', 'na', NUMBERS, `'(k(?=[\\\\s\\\\u2013/-]))?'`, `'(k)?'`],
  // 5, 9: the floor
  ['the lowest of between', 'na', CHECK, `    .replace(/\\bbetween (\\d+) and (?=\\d)/gi, '$1 to ')`, ``],
  ['numbers in words pass', 'na', CHECK, `const plain = inDigits(text)`, `const plain = text`],
  ['with ends the clause', 'na', CHECK, `clauseSpanAt(s.replace(/\\bwith\\b/gi, 'near'), at)`, `clauseSpanAt(s, at)`],
  ['by 200 kcal is one for a day', 'na', CHECK, `return 'a change';`, `return hit;`],
  ['where a raise starts is a plan', 'na', CHECK, `return 'a start';`, `return hit;`],
  ['do not leave is an order', 'na', CHECK, `const against = COACH_AGAINST.test(before);`, `const against = false;`],
  ['a target of too little is a plan', 'na', CHECK, `.replace(condemned ? GOAL_NOUN : /$^/, ' ')`, `.replace(/$^/, ' ')`],
  ['an order is no plan', 'na', CHECK, `(COACH_ORDER.test(before) || COACH_PLAN.test(rest))`, `COACH_PLAN.test(rest)`],
  ['an order with the number that was logged', 'na', CHECK, `|same|current|logged))* $`, `))* $`],
  ['as low as is a reason', 'na', NUMBERS, `(?<!\\bas \\w+ )as`, `as`],
  ['the words of a plan', 'nal', CHECK, `COACH_ORDER.test(before) || COACH_PLAN.test(rest)`, `COACH_ORDER.test(before)`],
  ['a target behind the number', 'na', CHECK, ` || GOAL_BEHIND.test(after);`, `;`],
  ['why not is a no', 'na', CHECK, `(?<!(?<!\\\\bwhy )\\\\bnot )`, `(?<!\\\\bnot )`],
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
