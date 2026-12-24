/** THROWAWAY (never merge): the last breaks. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const SVC = 'src/users/preferences.service.ts';
const UP = 'prisma/migrations/20270502013800_tour_state/migration.sql';
const SCHEMA = 'prisma/schema.prisma';
const [ME, RESTORE] = ['test/tour-keep-be.spec.ts', 'test/restore-schema-declared-objects-migration.spec.ts'];
const run = (file: string) => {
  writeFileSync('/tmp/b.json', '{}');
  spawnSync('npx', ['jest', '--config', 'jest.config.js', file, '--runInBand', '--json', '--outputFile=/tmp/b.json'], { stdio: 'ignore' });
  const r = JSON.parse(readFileSync('/tmp/b.json', 'utf8'));
  const all: { status: string; title: string }[] = (r.testResults ?? []).flatMap((t: { assertionResults: [] }) => t.assertionResults);
  return { total: all.length, red: all.filter((t) => t.status !== 'passed').map((t) => t.title) };
};
const BREAKS: [string, string, string, string, string][] = [
  ['without tour an empty body writes nothing', ME, SVC, 'tour !== undefined && ', ''],
  ['the time must be there', RESTORE, UP, '"tour_skipped_at" TIMESTAMP(3)', '"tour_skipped_at" TIMESTAMP(3) NOT NULL'],
  ['the list has no default', RESTORE, UP, " DEFAULT '{}'", ''],
  ['the migration forgets the time', RESTORE, UP, '  ADD COLUMN IF NOT EXISTS "tour_skipped_at" TIMESTAMP(3),\n', ''],
  ['the schema forgets the list', RESTORE, SCHEMA, '  tour_seen            String[]', '  // tour_seen'],
];
describe('BREAKS', () => {
  const was = new Map([SVC, UP, SCHEMA].map((f) => [f, readFileSync(f, 'utf8')]));
  afterEach(() => was.forEach((t, f) => writeFileSync(f, t)));
  it('control', () => {
    for (const f of [ME, RESTORE]) expect(run(f)).toMatchObject({ red: [] });
  }, 120_000);
  it.each(BREAKS)('%s', (name, spec, file, from, to) => {
    const t = was.get(file) ?? '';
    expect(t.replace(from, to)).not.toBe(t);
    writeFileSync(file, t.replace(from, to));
    const r = run(spec);
    process.stderr.write(`BREAK ${name} => ${r.red.length} of ${r.total} red: ${r.red.join(' | ').slice(0, 400)}\n`);
    expect(r.red.length).toBeGreaterThan(0);
  }, 120_000);
});
