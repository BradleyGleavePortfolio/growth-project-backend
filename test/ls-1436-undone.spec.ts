// @ts-nocheck
/** LS lens, round 1 of growth-project-backend#1436: parts of the change undone one at a time. Never merge. */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
jest.setTimeout(400_000);
const DTO = 'src/weight/weight.dto.ts';
const SVC = 'src/weight/weight.service.ts';
const PTM = 'src/ptm/ptm-heuristic.service.ts';
const OUT = '/tmp/ls-1436.json';

const run = (): string[] => {
  if (existsSync(OUT)) rmSync(OUT);
  const r = spawnSync(
    'npx',
    ['jest', '--ci', '--runInBand', '--json', `--outputFile=${OUT}`, 'test/weight.service.spec.ts', 'test/ptm-heuristic.service.spec.ts'],
    { encoding: 'utf8', env: { ...process.env, JEST_WORKER_ID: undefined } as Any },
  );
  if (!existsSync(OUT)) throw new Error(r.stderr.slice(-2000));
  const json = JSON.parse(readFileSync(OUT, 'utf8'));
  const red = json.testResults.flatMap((t: Any) => [
    ...(t.assertionResults.length === 0 ? [`BROKEN SUITE ${t.message.slice(0, 800)}`] : []),
    ...t.assertionResults.filter((a: Any) => a.status === 'failed').map((a: Any) => a.title),
  ]);
  return red;
};

it('LS: whole, both files are green', () => {
  expect(run()).toEqual([]);
});

it.each<[string, string, string, string, string]>([
  ['the future at UTC, not UTC+14', SVC, 'Date.now() + 14 * HOUR_MS', 'Date.now()', 'point 2'],
  ['no limit to the past', SVC, 'if (day < ymd(', 'if (day < "0" && day < ymd(', 'point 2'],
  ['the owner out of the write', SVC, 'updateMany({\n      where: { id, user_id: userId }', 'updateMany({\n      where: { id }', '404'],
  ['the row that is gone answers as nothing', SVC, 'if (!row) throw new NotFoundException(WEIGH_IN_NOT_FOUND);', '', 'removed while it is corrected'],
  ['the day not taken over', SVC, 'date: data.date === undefined ? undefined : movedDay(data.date)', 'date: undefined', 'point 1'],
  ['any ISO form', DTO, "  @Matches(/^\\d{4}-\\d{2}-\\d{2}$/, REAL_DAY)\n", '', 'point 1'],
  ['any ten characters of that shape', DTO, '  @IsISO8601({ strict: true }, REAL_DAY)\n', '', 'February 29'],
  ['a null day', DTO, '@ValidateIf((_dto, value) => value !== undefined)\n  @IsISO8601', '@IsOptional()\n  @IsISO8601', 'null'],
  ['the order by when it was logged', PTM, "{ date: 'desc' }, { logged_at: 'desc' }", "{ logged_at: 'desc' }, { date: 'desc' }", 'newest three by date'],
  ['fourteen days by the hour', PTM, '    since.setUTCHours(0, 0, 0, 0); // a weigh-in keeps a day, not an hour\n', '', '14 days'],
  ['a day to come counts', PTM, ', date: { lte: new Date(now.getTime() + (14 / 24) * DAY_MS) }', '', 'future'],
  ['the one before the oldest of three is lost', PTM, 'take: WEIGHT_TREND_SAMPLE + 1', 'take: WEIGHT_TREND_SAMPLE', '3 negative-delta'],
  ['the owner out of the trend', PTM, 'where: { user_id: userId, date: { lte', 'where: { date: { lte', "another client"],
  ['the first ever counts its whole weight', PTM, '(rows[i + 1] ?? r).weight_lbs', '(rows[i + 1]?.weight_lbs ?? 0)', 'first ever'],
])('LS undone: %s', (_l, file, from, to, words) => {
  const whole = readFileSync(file, 'utf8');
  expect(whole.split(from)).toHaveLength(2);
  try {
    writeFileSync(file, whole.replace(from, () => to));
    const red = run();
    console.log(`UNDONE ${_l}: ${red.length} red\n  ${red.join('\n  ')}`);
    expect(red.join('\n')).toContain(words);
    expect(red.join('\n')).not.toContain('BROKEN SUITE');
  } finally {
    writeFileSync(file, whole);
  }
});
