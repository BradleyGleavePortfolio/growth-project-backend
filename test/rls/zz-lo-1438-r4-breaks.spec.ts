// Review breaks of the LO lens for growth-project-backend#1438: each part that guards the heart undone alone. Only on a lane, never merged.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const TURNS = 'src/roman/context/roman-coach-client.service.ts';
const FINDER = 'src/roman/context/roman-coach-client.ts';
const BLOCK = 'src/roman/context/roman-coach-client-block.ts';
const NUMBERS = 'src/roman/guardrails/roman-coach-numbers.ts';
const ROMAN = 'src/roman/roman.service.ts';
const CHECK = 'src/roman/guardrails/roman-post-check.ts';
const PROMPTS = 'src/roman/roman.prompts.ts';
const SPECS = ['turn', 'numbers', 'block', 'btest-lo-1438-r3'].map((s) => `test/roman/coach-client/${s}.spec.ts`);

type Break = [name: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['nothing undone', TURNS, `let before: StoredAbout | null;`, `let before: StoredAbout | null;`],
  ['1 the roster is every client there is', TURNS, `where: { id: { in: ids } }`, `where: { role: 'student' }`],
  ['2 AI help is not asked before the read', TURNS, `(await this.egress.consentedClients([client.id], 'base', 'coach')).has(client.id);`, `client.id.length > 0;`],
  ['4 the send does not name the client', ROMAN, `? clientDataSubject(inQuestion.about, 'coach', 'base', caller.id)`, `? subject`],
  ['6 a grant gone at the send ends the turn', ROMAN, `heldBack = inQuestion !== null && err instanceof AiConsentRequiredException;`, `heldBack = inQuestion === null && err instanceof AiConsentRequiredException;`],
  ['7 a subject who left stays the subject', TURNS, `: roster.find((c) => c.id === about);`, `: typeof about === 'string' ? { id: about, name: 'Sarah Kim' } : undefined;`],
  ['8 an answer about another client is sent again', ROMAN, `return mark.about === about && !mark.held ?`, `return !mark.held ?`],
  ['9 the answer does not carry whom it is about', ROMAN, `        ...(inQuestion ? { copilot: { about: inQuestion.about } } : {}),\n`, ``],
  ['10 no check of the numbers', ROMAN, `inQuestion && !checked.rewritten\n`, `inQuestion && checked.rewritten\n`],
  ['14 a kind without the right is read', BLOCK, `const may = scopes.get(clientId) ?? new Set<string>();`, `const may = new Set<string>(COACH_FITNESS_SCOPES);`],
  ['18 a Quick workout without the right to workouts', BLOCK, `workouts\n        ? prisma.workoutSession`, `workouts || !workouts\n        ? prisma.workoutSession`],
  ['20 heldBack is not looked at', TURNS, `      !heldBack &&\n`, `      !(heldBack && !heldBack) &&\n`],
  ['21 the line of a held client is lost in the merge', ROMAN, `const reply = [numbers, held?.line].filter(Boolean).join('\\n\\n');`, `const reply = numbers;`],
  ['22 the client in the read of the open alert', BLOCK, `          client_id: clientId,\n          coach_id: coachId,\n          // #DYN-E66`, `          coach_id: coachId,\n          // #DYN-E66`],
  ['23 every kind of alert is told', BLOCK, `          alert_type: { in: [...COMMUNITY_SAFETY_TYPES] },\n`, ``],
  ['24 an assistant hears of the alert', BLOCK, `if (alert && client.coach_id === coachId) {`, `if (alert) {`],
  ['25 a told number goes out (edit 1)', CHECK, `      const wholeDay = WHOLE_DAY.test(clause)`, `      if (told && !planned) return hit;\n      const wholeDay = WHOLE_DAY.test(clause)`],
  ['26 over is a change again (edit 2)', CHECK, `|short|above|(?:under|below)(?!`, `|short|above|(?:over|under|below)(?!`],
  ['27 active and burn anywhere before (edit 3)', CHECK, `|(?:gap|difference|shortfall)\\\\b[^,;]*|(?:cut|trim`, `|(?:gap|difference|shortfall)\\\\b[^,;]*|(?:burn(?:s|ed|ing)?|active)\\\\b[^,;]*|(?:cut|trim`],
  ['28 no floor rule in the coach frame', PROMPTS, `        \`Never suggest or agree to a daily number`, `        \`Suggest or agree to a daily number`],
];

type Case = { title: string; status: string };
type Result = { cases: Case[]; note: string };
const ROOT = resolve(__dirname, '../..');

function copied(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lo-break-'));
  for (const path of ['src', 'test', 'prisma', 'docs', 'package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js'])
    cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

async function run(dir: string, [, file, from, to]: Break): Promise<Result> {
  const now = readFileSync(join(dir, file), 'utf8');
  try {
    rmSync(join(dir, 'out.json'), { force: true });
    if (now.split(from).length !== 2) return { cases: [], note: `NOT ONE PLACE ${file}: ${from}` };
    writeFileSync(join(dir, file), now.replace(from, () => to));
    const said = await new Promise<string>((done) => {
      const args = ['--ci', '--runInBand', '--json', '--outputFile=out.json', ...SPECS];
      const child = spawn(process.execPath, [join(ROOT, 'node_modules/jest/bin/jest.js'), ...args], { cwd: dir, timeout: 240_000 });
      let text = '';
      child.stderr.on('data', (part) => (text += part));
      child.stdout.resume();
      child.on('close', () => done(text));
    });
    try {
      const got = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
      const cases: Case[] = got.testResults.flatMap((r: { assertionResults: Case[] }) => r.assertionResults);
      const loaded = got.testResults.every((r: { assertionResults: Case[] }) => r.assertionResults.length > 0);
      return { cases, note: loaded ? '' : `NOT LOADED ${said.slice(0, 600)}` };
    } catch {
      return { cases: [], note: `NO RESULT ${said.slice(-600)}` };
    }
  } finally {
    writeFileSync(join(dir, file), now);
  }
}

describe('each part that guards the heart, undone alone', () => {
  const results = new Map<string, Result>();
  beforeAll(async () => {
    const waiting = [...BREAKS];
    const lane = async () => {
      const dir = copied();
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const result = await run(dir, next);
        results.set(next[0], result);
        const red = result.cases.filter((c) => c.status === 'failed');
        process.stdout.write(`\n● BREAK ${next[0]}: ${red.length} of ${result.cases.length} red ${result.note} | ${red[0]?.title.slice(0, 120) ?? ''}\n`);
      }
    };
    await Promise.all([lane(), lane(), lane(), lane()]);
  }, 14 * 60_000);

  it.each(BREAKS)('%s', (name, _file, from, to) => {
    const { cases, note } = results.get(name) ?? { cases: [], note: 'NOT RUN' };
    expect(note).toBe('');
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (from === to) expect(red).toEqual([]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
