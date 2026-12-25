/** LO review probe: the pull request's own two test files against a service with one thing broken at a time. Throwaway. */
import { spawnSync } from 'child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'fs';

const FILE = 'src/users/preferences.service.ts';
const DTO = 'src/users/preferences.dto.ts';
const LIVE = ['--config', 'jest.rls.config.js', 'test/rls/tour-keep-rls.spec.ts'];
const HTTP = ['--config', 'jest.config.js', 'test/tour-keep-be.spec.ts'];
const jest = (args: string[], tag: string) => {
  const out = `/tmp/lo-${tag}.json`;
  spawnSync('npx', ['jest', ...args, '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], {
    env: process.env,
    stdio: 'ignore',
  });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const red = r.testResults[0].assertionResults
    .filter((t: { status: string }) => t.status === 'failed')
    .map((t: { title: string }) => t.title.slice(0, 60));
  return { passed: r.numPassedTests, failed: r.numFailedTests, broken: r.numRuntimeErrorTestSuites, red };
};
const cases: [name: string, file: string, from: string, to: string, runs: 'live' | 'http' | 'both'][] = [
  ['the later skip wins the time', FILE, 'COALESCE(p."tour_skipped_at", EXCLUDED."tour_skipped_at")', 'COALESCE(EXCLUDED."tour_skipped_at", p."tour_skipped_at")', 'live'],
  ['a restart forgets the skip of the same body', FILE, 'THEN EXCLUDED."tour_skipped_at"', 'THEN NULL', 'live'],
  ['a restart leaves the tips', FILE, 'CASE WHEN ${restart}::boolean THEN EXCLUDED."tour_seen"', 'CASE WHEN false THEN EXCLUDED."tour_seen"', 'live'],
  ['the new list takes the place of the old one', FILE, 'ELSE (p."tour_seen" ||', 'ELSE (\'{}\'::text[] ||', 'live'],
  ['the tour resets the units', FILE, '"updated_at" = EXCLUDED."updated_at"', '"updated_at" = EXCLUDED."updated_at", "units" = EXCLUDED."units"', 'live'],
  ['another person can be named', FILE, 'VALUES (${randomUUID()}, ${userId},', 'VALUES (${randomUUID()}, ${String(said.user_id ?? userId)},', 'http'],
  ['the settings beside a tour are dropped', FILE, 'tour !== undefined && Object.keys(others).length === 0', 'tour !== undefined', 'both'],
  ['two writes without a transaction', FILE, 'await this.prisma.$transaction([othersWrite, tourWrite])', '[await othersWrite, await tourWrite] as const', 'http'],
  ['the answer never says skipped', FILE, 'skipped: Boolean(row.tour_skipped_at)', 'skipped: false', 'both'],
  ['an id may start with a capital letter', DTO, '/^[a-z][A-Za-z0-9_]{1,31}$/', '/^[A-Za-z][A-Za-z0-9_]{1,31}$/', 'http'],
  ['61 ids fit', DTO, 'TOUR_SEEN_MAX = 60', 'TOUR_SEEN_MAX = 61', 'both'],
  ['new ids by the alphabet instead of the order they came in', FILE, 'ORDER BY n."place"', 'ORDER BY n."id"', 'live'],
];

describe('LO breaks', () => {
  it('unbroken: both files are green on main as it is now', () => {
    const [live, http] = [jest(LIVE, 'live0'), jest(HTTP, 'http0')];
    console.log(`LOBREAK unbroken live ${JSON.stringify(live)} http ${JSON.stringify(http)}`);
    expect([live.failed, live.broken, http.failed, http.broken]).toEqual([0, 0, 0, 0]);
  }, 300000);

  it.each(cases)('%s: red', (name, file, from, to, runs) => {
    const text = readFileSync(file, 'utf8');
    expect(text.split(from)).toHaveLength(2);
    try {
      writeFileSync(file, text.replace(from, () => to));
      const got = [
        ...(runs === 'http' ? [] : [jest(LIVE, 'live')]),
        ...(runs === 'live' ? [] : [jest(HTTP, 'http')]),
      ];
      console.log(`LOBREAK ${name}: ${JSON.stringify(got)}`);
      expect(got.some((g) => g.failed > 0)).toBe(true);
    } finally {
      writeFileSync(file, text);
    }
  }, 300000);

  it('red proof: the service of main in place of the new one', () => {
    copyFileSync(FILE, '/tmp/lo-kept.ts');
    const main = readFileSync('test/rls/lo-tour/main-preferences.ts', 'utf8')
      .replace('../../../src/prisma.service', '../prisma.service')
      .replace('../../../src/users/preferences.dto', './preferences.dto')
      .replace('MainPreferencesService', 'PreferencesService');
    try {
      writeFileSync(FILE, main);
      const [live, http] = [jest(LIVE, 'live'), jest(HTTP, 'http')];
      console.log(`LOBREAK main's service: live ${JSON.stringify(live)} http ${JSON.stringify(http)}`);
      expect(live.failed).toBeGreaterThan(5);
      expect(http.failed).toBeGreaterThan(5);
    } finally {
      copyFileSync('/tmp/lo-kept.ts', FILE);
    }
  }, 300000);
});
