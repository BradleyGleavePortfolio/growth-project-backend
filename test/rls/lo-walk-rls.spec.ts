import { spawnSync } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
jest.setTimeout(500_000);
describe('BUILDER-NOTE: every place in the source', () => {
  const src = join(__dirname, '..', '..', 'src');
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.includes('lo-mut'))
    .map((name) => ({ name, text: readFileSync(join(src, name), 'utf8') }));
  /** The text after each match, as far as one row reaches. */
  const after = (find: RegExp, length: number) =>
    files.flatMap(({ name, text }) =>
      [...text.matchAll(find)].map((m) => ({ name, row: text.slice(m.index, m.index + length) })),
    );

  it('that writes a version of a workout writes the note in it', () => {
    // A version's other fields are read with `plan_meta_json: true`, which writes nothing.
    const writers = after(/plan_meta_json: (?!true)/g, 420);
    expect(new Set(writers.map((w) => w.name)).size).toBeGreaterThanOrEqual(8);
    const silent = writers.filter((w) => !/planMetaJson\(|day_note|args\.planMeta/.test(w.row));
    expect(silent.map((w) => w.name)).toEqual([]);
  });

  it("that makes a client's day says where its text comes from", () => {
    const makers = after(/\bclientWorkoutAssignment\.create\(|assignmentRows\.push\(/g, 700);
    expect(makers.length).toBeGreaterThanOrEqual(4);
    const silent = makers.filter((w) => !/client_note/.test(w.row)).map((w) => w.name);
    // finishRemovedDay: a day the coach took away while the client did it; it has no text, as before.
    expect(silent).toEqual(['workout-builder/workout-builder.service.ts']);
    // Many days in one go: only from the rows that are looked at above.
    const inOneGo = after(/\bclientWorkoutAssignment\.(createMany\w*|upsert)\(/g, 80);
    expect(inOneGo.length).toBeGreaterThanOrEqual(1);
    const others = inOneGo.filter((w) => !/data: assignmentRows/.test(w.row));
    expect(others.map((w) => w.name)).toEqual([]);
  });

  it('that makes a workout takes the note along, except a new workout and an import', () => {
    const makers = after(/\bworkoutPlan\.create\(|\bplanRows\.push\(/g, 600);
    expect(makers.length).toBeGreaterThanOrEqual(7);
    const silent = makers.filter((w) => !/day_note/.test(w.row)).map((w) => w.name);
    const [imported, blank] = ['scout/reconstruct/native/native-writers.ts', 'workout-builder'];
    expect(silent.sort()).toEqual([imported, `${blank}/workout-builder.service.ts`]);
  });
});

it('LO: a read that forgets the column does not compile, and nothing else is wrong', () => {
  const root = join(__dirname, '..', '..');
  const out = spawnSync('npx', ['tsc', '--noEmit', '-p', 'tsconfig.json'], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=6144' } });
  const errors = out.stdout.split('\n').filter((l) => l.includes('error TS') && !l.startsWith('test/rls/lo-'));
  console.warn('LO TSC ' + JSON.stringify(errors.map((e) => e.slice(0, 260))));
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.filter((l) => !l.startsWith('src/workout-builder/lo-mut3.ts'))).toEqual([]);
});
