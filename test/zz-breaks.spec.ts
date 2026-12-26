/** CLIPS-HOME-BE, only on the lane, never merged: each part undone alone. */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Edit = [file: string, from: string, to: string];
type Case = { title: string; status: string };
const ROOT = resolve(__dirname, '..');
const CONFIG = 'jest.config.js';
const AT_ONCE = 2;
const COPIED = ['src', 'scripts', 'prisma/schema.prisma', 'test', 'package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js'];
const CLIPS = 'src/exercise-library/exercise-clips.ts';
const COPY = 'src/workout-builder/program-week-copy.ts';
const [A, B] = ['test/exercise-clips.spec.ts', 'test/program-week-copy.spec.ts'];
const BREAKS: Record<string, [spec: string, ...edits: Edit[]]> = {
  '00 nothing undone, the clips': [A],
  '01 nothing undone, the copy of a week': [B],
  '02 an error of the list is not looked at': [A, [CLIPS, `const { data, error } = await this.bucket().list(`, `const { data } = await this.bucket().list(`], [CLIPS, `signal });\n      if (error) throw error;`, `signal });`]],
  '03 only the first page': [A, [CLIPS, `if (data.length < PAGE) return names;`, `return names;`]],
  '04 the comma is needed again': [B, [COPY, `,? Day`, `, Day`]],
  '05 a longer name counts as a place': [B, [COPY, `Day \\d+$/;`, `Day \\d+/;`]],
  '06 a name that ends with a place counts as one': [B, [COPY, `/^Week \\d+,?`, `/Week \\d+,?`]],
};
type Result = { cases: Case[]; note: string };
async function run(spec: string, edits: Edit[]): Promise<Result> {
  const dir = mkdtempSync(join(tmpdir(), 'break-'));
  try {
    for (const path of COPIED) cpSync(join(ROOT, path), join(dir, path), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
    for (const [file, from, to] of edits) {
      const now = readFileSync(join(dir, file), 'utf8');
      if (now.split(from).length !== 2) return { cases: [], note: `NOT ONE PLACE ${file}: ${from}` };
      writeFileSync(join(dir, file), now.replace(from, () => to));
    }
    const said = await new Promise<string>((done) => {
      const args = ['--config', CONFIG, '--ci', '--runInBand', '--json', '--outputFile=out.json', spec];
      const child = spawn(process.execPath, [join(ROOT, 'node_modules/jest/bin/jest.js'), ...args], { cwd: dir, timeout: 240_000 });
      let text = '';
      child.stderr.on('data', (part) => (text += part));
      child.stdout.resume();
      child.on('close', () => done(text));
    });
    try {
      const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
      const cases = out.testResults.flatMap((r: any) => r.assertionResults) as Case[];
      return { cases, note: cases.length ? '' : `NOT LOADED ${said.slice(0, 600)}` };
    } catch {
      return { cases: [], note: `NO RESULT ${said.slice(-600)}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('each part undone alone', () => {
  const results = new Map<string, Result>();
  beforeAll(async () => {
    const waiting = Object.entries(BREAKS);
    const lane = async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        const [name, [spec, ...edits]] = next;
        const result = await run(spec, edits);
        results.set(name, result);
        const red = result.cases.filter((c) => c.status === 'failed');
        const lines = red.map((c) => `● ${name.slice(0, 2)}   ${c.title}\n`).join('');
        process.stdout.write(`\n● BREAK ${name}: ${red.length} of ${result.cases.length} red ${result.note}\n${lines}`);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, lane));
  }, 20 * 60_000);

  it.each(Object.entries(BREAKS))('%s', (name, [, ...edits]) => {
    const { cases, note } = results.get(name)!;
    expect(note).toBe('');
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (edits.length === 0) expect([cases.length > 4, red]).toEqual([true, []]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
