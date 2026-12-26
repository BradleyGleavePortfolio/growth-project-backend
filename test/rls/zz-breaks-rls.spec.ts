/** CLIPS-HOME-BE, only on the lane, never merged: each part of the migration undone alone. */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Edit = [file: string, from: string, to: string];
type Case = { title: string; status: string };
const ROOT = resolve(__dirname, '../..');
const CONFIG = 'jest.rls.config.js';
const AT_ONCE = 1; // one database for all
const COPIED = ['src', 'scripts', 'prisma', 'test', 'package.json', 'tsconfig.json', 'babel.config.js', 'jest.config.js', 'jest.rls.config.js'];
const UP = 'prisma/migrations/20270502014800_exercise_clips_bucket/migration.sql';
const DOWN = 'prisma/migrations/20270502014800_exercise_clips_bucket/down.sql';
const A = 'test/rls/exercise-clips-bucket-rls.spec.ts';
const P = 'test/rls/plan-days-save-be.spec.ts';
const SAVE = 'src/workout-builder/plan-days.service.ts';
const BREAKS: Record<string, [spec: string, ...edits: Edit[]]> = {
  '00 nothing undone': [A],
  '01 the fence is not restrictive': [A, [UP, `    AS RESTRICTIVE\n`, `    AS PERMISSIVE\n`]],
  '02 the fence lets a file in': [A, [UP, `WITH CHECK (bucket_id IS DISTINCT FROM 'exercise-clips')`, `WITH CHECK (true)`]],
  '03 the fence does not hold a signed-in person': [A, [UP, `    TO PUBLIC\n`, `    TO anon\n`]],
  '04 the bucket is made public': [A, [UP, `'exercise-clips', false)`, `'exercise-clips', true)`]],
  '05 a public bucket stays public': [A, [UP, `DO UPDATE SET public = false WHERE b.public IS DISTINCT FROM false`, `DO NOTHING`]],
  '06 each run writes the bucket': [A, [UP, ` WHERE b.public IS DISTINCT FROM false`, ``]],
  '07 a database without storage is not left alone': [A, [UP, `nothing to do.';\n    RETURN;`, `nothing to do.';`]],
  '08 the way back does not look for clips': [A, [DOWN, `IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'exercise-clips') THEN`, `IF false THEN`]],
  '09 the way back forgets the guard of the storage': [A, [DOWN, `  PERFORM set_config('storage.allow_delete_query', 'true', true);\n`, ``]],
  '11 a query for each day inside the save': [P, [SAVE, `const changed = writes.map((w) => w.id);`, `const changed = writes.map((w) => w.id);\n      for (const _ of writes) await tx.clientWorkoutAssignment.count({ where: { id } });`]],
  '12 a query for each day after the answer': [P, [SAVE, `return answer({ ...a, client_note: note, snapshot }, changed, was);\n    });`, `return answer({ ...a, client_note: note, snapshot }, changed, was);\n    });\n    void (async () => { for (const _ of (saved as any).changed) { await new Promise((n) => setTimeout(n, 60)); await this.prisma.user.count(); } })();`]],
  '10 the way back leaves the fence': [A, [DOWN, `  DROP POLICY IF EXISTS exercise_clips_api_roles_fence ON storage.objects;\n`, ``]],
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

const AGAIN = /^(11|12) /;
describe('each part undone alone', () => {
  const results = new Map<string, Result>();
  beforeAll(async () => {
    const waiting = Object.entries(BREAKS).filter(([name]) => AGAIN.test(name));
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

  it.each(Object.entries(BREAKS).filter(([name]) => AGAIN.test(name)))('%s', (name, [, ...edits]) => {
    const { cases, note } = results.get(name)!;
    expect(note).toBe('');
    const red = cases.filter((c) => c.status === 'failed').map((c) => c.title);
    if (edits.length === 0) expect([cases.length > 4, red]).toEqual([true, []]);
    else expect(red.length).toBeGreaterThan(0);
  });
});
