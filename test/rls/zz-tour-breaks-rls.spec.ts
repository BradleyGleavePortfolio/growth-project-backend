/** THROWAWAY (never merge): each part of the change undone once; a named case of the two test files must turn red. */
import { execFileSync, spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const DB = (process.env.TEST_DATABASE_URL ?? '').split('?')[0];
const SVC = 'src/users/preferences.service.ts';
const DTO = 'src/users/preferences.dto.ts';
const UP = 'prisma/migrations/20270502013800_tour_state/migration.sql';
const DOWN = 'prisma/migrations/20270502013800_tour_state/down.sql';
const run = (kind: 'u' | 'l') => {
  const [config, file] =
    kind === 'u'
      ? ['jest.config.js', 'test/tour-keep-be.spec.ts']
      : ['jest.rls.config.js', 'test/rls/tour-keep-rls.spec.ts'];
  const out = `/tmp/breaks-${kind}.json`;
  writeFileSync(out, '{}');
  const args = ['jest', '--config', config, file, '--runInBand', '--testTimeout=30000', '--json', `--outputFile=${out}`];
  spawnSync('npx', args, { stdio: 'ignore', env: process.env });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const all: { status: string; title: string }[] = (r.testResults ?? []).flatMap(
    (t: { assertionResults: [] }) => t.assertionResults,
  );
  return { total: all.length, red: all.filter((t) => t.status !== 'passed').map((t) => `${kind}: ${t.title}`) };
};
type Break = [name: string, kinds: string, file: string, from: string | RegExp, to: string];
const BREAKS: Break[] = [
  ['skipped: any true-like value', 'u', SVC, 'said.skipped === true', 'Boolean(said.skipped)'],
  ['restart: any true-like value', 'u', SVC, 'said.restart === true', 'Boolean(said.restart)'],
  ['an id of one letter fits', 'u', DTO, '{1,31}$/', '{0,31}$/'],
  ['an id of 33 fits', 'u', DTO, '{1,31}$/', '{1,32}$/'],
  ['an id of 32 does not fit', 'u', DTO, '{1,31}$/', '{1,30}$/'],
  ['an id may start with a capital', 'u', DTO, '/^[a-z]', '/^[A-Za-z]'],
  ['an id may hold a dash', 'u', DTO, '[A-Za-z0-9_]{', '[A-Za-z0-9_-]{'],
  ['an id may hold no capital', 'u', DTO, '[A-Za-z0-9_]{', '[a-z0-9_]{'],
  ['an id is looked for anywhere in the text', 'u', DTO, '{1,31}$/', '{1,31}/'],
  ['a value that is no text is tested as text', 'u', SVC, "typeof id === 'string' && TOUR_ID.test(id)", 'TOUR_ID.test(String(id))'],
  ['seen need not be a list', 'u', SVC, 'Array.isArray(said.seen) ? said.seen.filter(fits) : []', 'Object.values(said.seen ?? {}).filter(fits)'],
  ['an id twice in one body', 'u', SVC, /\[\.\.\.new Set\((Array\.isArray\(said\.seen\) \? said\.seen\.filter\(fits\) : \[\])\)\]/, '$1'],
  ['no cut before the statement', 'ul', SVC, 'seen.slice(0, TOUR_SEEN_MAX)', 'seen'],
  ['a body that says nothing writes', 'u', SVC, 'if (!skipped && !restart && seen.length === 0) return null;', ''],
  ['a restart alone says nothing', 'u', SVC, 'if (!skipped && !restart && seen', 'if (!skipped && seen'],
  ['a skip alone says nothing', 'l', SVC, 'if (!skipped && !restart && seen', 'if (!restart && seen'],
  ['only tour takes the write of the others too', 'ul', SVC, 'if (tour !== undefined && Object.keys(others).length === 0) {', 'if (false as boolean) {'],
  ['with tour the others are not written', 'ul', SVC, ' && Object.keys(others).length === 0', ''],
  ['without tour nothing is written', 'ul', SVC, 'tour !== undefined && ', ''],
  ['two writes without a transaction', 'u', SVC, 'await this.prisma.$transaction([othersWrite, tourWrite])', '[await othersWrite, await tourWrite]'],
  ['both are answered with the row before the last write', 'ul', SVC, 'const [, [row]] = await this.prisma.$transaction([othersWrite, tourWrite]);', 'const [row] = await this.prisma.$transaction([othersWrite, tourWrite]);'],
  ['the tour first, the others after it', 'ul', SVC, 'const [, [row]] = await this.prisma.$transaction([othersWrite, tourWrite]);', 'const [[row]] = await this.prisma.$transaction([tourWrite, othersWrite]);'],
  ['a later skip moves the time', 'l', SVC, 'COALESCE(p."tour_skipped_at", EXCLUDED."tour_skipped_at")', 'COALESCE(EXCLUDED."tour_skipped_at", p."tour_skipped_at")'],
  ['a tip takes the skip back', 'l', SVC, 'COALESCE(p."tour_skipped_at", EXCLUDED."tour_skipped_at")', 'EXCLUDED."tour_skipped_at"'],
  ['a skip counts only without a row', 'l', SVC, 'COALESCE(p."tour_skipped_at", EXCLUDED."tour_skipped_at")', 'p."tour_skipped_at"'],
  ['restart leaves the skip', 'l', SVC, /"tour_skipped_at" = CASE WHEN \$\{restart\}::boolean/, '"tour_skipped_at" = CASE WHEN (${restart}::boolean AND false)'],
  ['restart leaves the tips', 'l', SVC, /"tour_seen" = CASE WHEN \$\{restart\}::boolean/, '"tour_seen" = CASE WHEN (${restart}::boolean AND false)'],
  ['the new list takes the place of the old', 'l', SVC, '(p."tour_seen" || ARRAY(', '(ARRAY[]::text[] || ARRAY('],
  ['an id that is there comes twice', 'l', SVC, 'WHERE n."id" <> ALL (p."tour_seen") ', ''],
  ['the new ids in another order', 'l', SVC, 'ORDER BY n."place"', 'ORDER BY n."place" DESC'],
  ['no cut in the row', 'l', SVC, '[1:${TOUR_SEEN_MAX}::int]', '[1:(${TOUR_SEEN_MAX}::int + 1000)]'],
  ['61 ids', 'ul', DTO, 'TOUR_SEEN_MAX = 60', 'TOUR_SEEN_MAX = 61'],
  ['the time of the skip in the zone of the session', 'l', SVC, "THEN now() AT TIME ZONE 'UTC' END", 'THEN now() END'],
  ['the time of the write in the zone of the session', 'l', SVC, "::text[], now() AT TIME ZONE 'UTC')", '::text[], now())'],
  ['the time of the write stays', 'l', SVC, /,\s*"updated_at" = EXCLUDED\."updated_at"/, ''],
  ['the answer never says skipped', 'ul', SVC, 'Boolean(row.tour_skipped_at)', 'false'],
  ['the answer has no ids', 'ul', SVC, 'seen: row.tour_seen ?? []', 'seen: []'],
  ['without a row the answer has no tour', 'ul', DTO, '  tour: { skipped: false, seen: [] },\n', ''],
  ['two writes that read first (no union in the database)', 'l', SVC, 'const [row] = tourWrite ? await tourWrite : [];', 'const was = (await this.getPreferences(userId)).tour; const [row] = tourWrite ? await tourWrite : []; if (row) { row.tour_seen = [...new Set([...was.seen, ...((tour as { seen?: string[] }).seen ?? [])])].slice(0, 60); await this.prisma.userPreferences.update({ where: { user_id: userId }, data: { tour_seen: row.tour_seen } }); }'],
  ['migration: the list may be empty (null)', 'l', UP, 'TEXT[] NOT NULL DEFAULT', 'TEXT[] DEFAULT'],
  ['migration: no default', 'l', UP, "TEXT[] NOT NULL DEFAULT '{}'", 'TEXT[]'],
  ['migration: a time with a zone', 'l', UP, 'TIMESTAMP(3)', 'TIMESTAMPTZ(3)'],
  ['migration: cannot run twice', 'l', UP, 'ADD COLUMN IF NOT EXISTS "tour_seen"', 'ADD COLUMN "tour_seen"'],
  ['down leaves the list', 'l', DOWN, '  DROP COLUMN IF EXISTS "tour_seen",\n', ''],
  ['down leaves the time', 'l', DOWN, ',\n  DROP COLUMN IF EXISTS "tour_skipped_at"', ''],
];

describe('BREAKS', () => {
  const originals = new Map([SVC, DTO, UP, DOWN].map((f) => [f, readFileSync(f, 'utf8')]));
  const restore = () => originals.forEach((text, f) => writeFileSync(f, text));
  afterEach(() => {
    restore();
    for (const f of [DOWN, UP]) execFileSync('psql', [DB, '-Xq', '-v', 'ON_ERROR_STOP=1', '-f', f]);
  });
  it('control: nothing undone, both files green', () => {
    const [u, l] = [run('u'), run('l')];
    console.log(`CONTROL u ${u.total} red ${u.red.join(' | ')}; l ${l.total} red ${l.red.join(' | ')}`);
    expect([u.red, l.red, u.total > 0, l.total > 0]).toEqual([[], [], true, true]);
  }, 120_000);
  it.each(BREAKS)('%s', (name, kinds, file, from, to) => {
    const text = originals.get(file) ?? '';
    const broken = text.replace(from, to);
    expect(broken).not.toBe(text);
    writeFileSync(file, broken);
    const red = [...kinds].flatMap((k) => {
      const r = run(k as 'u' | 'l');
      return r.total ? r.red : [`${k}: DID NOT RUN`];
    });
    process.stderr.write(`BREAK ${name} => ${red.length} red: ${red.join(' | ').slice(0, 600)}\n`);
    for (const k of kinds) expect(red.some((t) => t.startsWith(`${k}: `))).toBe(true);
    expect(red.join()).not.toContain('DID NOT RUN');
  }, 240_000);
});
