// Review driver of the LO lens, round 3: small changes tried on a copy. Only on a lane, never merged.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FILE = 'src/roman/guardrails/roman-post-check.ts';
const ROOT = resolve(__dirname, '../../..');
const DIR = 'test/roman/coach-client';
const TOLD = "      // Told as eaten, and not the number of the log: the check of the numbers holds it against the block.\n      if (told && !planned) return hit;\n";
const OVER: [string, string] = ["(?:over|under|below)(?! (?:the (?:next|last|coming|course|week)|(?:\\w+ )?(?:meals|days|weeks|months))\\b))\\b|^ (?:left", "(?:under|below)(?! (?:the (?:next|last|coming|course|week)|(?:\\w+ )?(?:meals|days|weeks|months))\\b))\\b|^ (?:left"];
const BURN: [string, string] = ["(?:burn(?:s|ed|ing)?|active)\\\\b[^,;]*|(?:cut|trim|remove|subtract|add|burn)(", "(?:cut|trim|remove|subtract|add|burn(?:s|ed|ing)?)("];
const TRIES: [string, [string, string][]][] = [
  ['V1 told line out', [[TOLD, '']]],
  ['V2 told line, over, active out', [[TOLD, ''], OVER, BURN]],
];
jest.setTimeout(10 * 60_000);
(process.env.LO_INNER ? it.skip : it).each(TRIES)('%s', async (name, edits) => {
  const dir = mkdtempSync(join(tmpdir(), 'lo-try-'));
  for (const p of ['src', 'test', 'prisma', 'docs', 'package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js'])
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  let text = readFileSync(join(dir, FILE), 'utf8');
  for (const [from, to] of edits) {
    if (text.split(from).length !== 2) throw new Error(`NOT ONE PLACE ${from}`);
    text = text.replace(from, () => to);
  }
  writeFileSync(join(dir, FILE), text);
  const out = join(dir, 'lo-out.txt');
  const args = ['--ci', '--json', '--outputFile=out.json', DIR];
  await new Promise<void>((done) => {
    const child = spawn(process.execPath, [join(ROOT, 'node_modules/jest/bin/jest.js'), ...args], { cwd: dir, env: { ...process.env, LO_OUT: out, LO_INNER: '1' } });
    child.stdout.resume();
    child.stderr.resume();
    child.on('close', () => done());
  });
  const got = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
  type Case = { status: string; fullName: string };
  const cases: Case[] = got.testResults.flatMap((r: { assertionResults: Case[] }) => r.assertionResults);
  const red = cases.filter((c) => c.status === 'failed');
  const lines = [`● TRY ${name}: ${red.length} of ${cases.length} red`, ...red.map((c) => `● TRY ${name} RED ${c.fullName.slice(0, 260)}`)];
  const mine = existsSync(out) ? readFileSync(out, 'utf8').split('\n').map((l) => l.replace('● R3', `● ${name.slice(0, 2)}`)) : ['● TRY no lines'];
  process.stdout.write(`\n${[...lines, ...mine].join('\n')}\n`);
  expect(cases.length).toBeGreaterThan(500);
});
