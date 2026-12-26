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
const SPECS = ['turn', 'numbers', 'block', 'find-client'].map((s) => `test/roman/coach-client/${s}.spec.ts`);

type Break = [name: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['nothing undone', TURNS, `let before: StoredAbout | null;`, `let before: StoredAbout | null;`],
  ['1 the roster is every client there is', TURNS, `where: { id: { in: ids } }`, `where: { role: 'student' }`],
  ['2 AI help is not asked before the read', TURNS, `(await this.egress.consentedClients([client.id], 'base', 'coach')).has(client.id);`, `client.id.length > 0;`],
  ['3 the client is read before AI help is asked', TURNS, `    const allowed =\n`, `    await readCoachClientBlock(this, coachId, client.id, new Date()).catch(() => null);\n    const allowed =\n`],
  ['4 the send does not name the client', ROMAN, `? clientDataSubject(inQuestion.about, 'coach', 'base', caller.id)`, `? subject`],
  ['5 the send does not name the coach', ROMAN, `clientDataSubject(inQuestion.about, 'coach', 'base', caller.id)`, `clientDataSubject(inQuestion.about, 'coach', 'base')`],
  ['6 a grant gone at the send ends the turn', ROMAN, `heldBack = inQuestion !== null && err instanceof AiConsentRequiredException;`, `heldBack = inQuestion === null && err instanceof AiConsentRequiredException;`],
  ['7 a subject who left stays the subject', TURNS, `: roster.find((c) => c.id === about);`, `: typeof about === 'string' ? { id: about, name: 'Sarah Kim' } : undefined;`],
  ['8 an answer about another client is sent again', ROMAN, `return mark.about === about && !mark.held ?`, `return !mark.held ?`],
  ['9 the answer does not carry whom it is about', ROMAN, `        ...(inQuestion ? { copilot: { about: inQuestion.about } } : {}),\n`, ``],
  ['10 no check of the numbers', ROMAN, `inQuestion && !checked.rewritten\n`, `inQuestion && checked.rewritten\n`],
  ['11 twenty percent of rounding', NUMBERS, `Math.abs(known) * 0.02`, `Math.abs(known) * 0.2`],
  ['12 grams for pounds', NUMBERS, `k.unit === unit && near(value, k.value)`, `near(value, k.value)`],
  ['13 a range is checked at its end only', NUMBERS, `const first = low ? [`, `const first = low && !low ? [`],
  ['14 a kind without the right is read', BLOCK, `const may = scopes.get(clientId) ?? new Set<string>();`, `const may = new Set<string>(COACH_FITNESS_SCOPES);`],
  ['15 two who fit equally: the first is taken', FINDER, `who = fit.rank > best.rank ? [client] : [...who, client];`, `who = fit.rank > best.rank ? [client] : who;`],
  ['16 half a block when a read fails', TURNS, `return { kind: 'held', about: client.id, line: notReadLine(first) };`, `return { kind: 'none' };`],
  ['17 the Quick workout of anybody', BLOCK, `? prisma.workoutSession.findFirst({\n            where: { user_id: clientId, `, `? prisma.workoutSession.findFirst({\n            where: { `],
  ['18 a Quick workout without the right to workouts', BLOCK, `workouts\n        ? prisma.workoutSession`, `workouts || !workouts\n        ? prisma.workoutSession`],
  ['19 a full name does not win after a question back', TURNS, `const full = everybody.kind === 'one' && everybody.full;`, `const full = everybody.kind === 'one' && everybody.full && coachId === '';`],
  ['20 heldBack is not looked at', TURNS, `      !heldBack &&\n`, `      !(heldBack && !heldBack) &&\n`],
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
