import { spawnSync } from 'child_process';
import * as fs from 'fs';

const W = 'src/weight/weight.service.ts';
const D = 'src/weight/weight.dto.ts';
const H = 'src/ptm/ptm-heuristic.service.ts';
const breaks: Array<[string, string, string, string]> = [
  ['future at UTC, not UTC+14', W, 'Date.now() + 14 * HOUR_MS', 'Date.now()'],
  ['no rule of the future', W, 'if (day > ymd', 'if (false && day > ymd'],
  ['no rule of ten years', W, 'if (day < ymd', 'if (false && day < ymd'],
  ['ten years one day longer', W, 'OLDEST_DAYS = 3650', 'OLDEST_DAYS = 3651'],
  ['user_id out of the write', W, 'updateMany({\n      where: { id, user_id: userId }', 'updateMany({\n      where: { id }'],
  ['user_id out of the answer', W, 'findFirst({ where: { id, user_id: userId } })', 'findFirst({ where: { id } })'],
  ['user_id out of the removal', W, 'deleteMany({ where: { id, user_id: userId } })', 'deleteMany({ where: { id } })'],
  ['date not among the three', W, ' && data.date === undefined) {', ') {'],
  ['an empty answer after a removal', W, 'if (!row) throw', 'if (false) throw'],
  ['the memory not cleared', W, "corrected weight.\n    this.aiContext.invalidateForUser(userId);", 'corrected weight.'],
  ['a correction sends a signal', W, 'if (!row) throw', "this.ptm.emit(userId, 'weight_logged', 0);\n    if (!row) throw"],
  ['any ISO form is taken', D, '  @Matches(/^\\d{4}-\\d{2}-\\d{2}$/, REAL_DAY)\n', ''],
  ['a day that does not exist is taken', D, '  @IsISO8601({ strict: true }, REAL_DAY)\n', ''],
  ['null is taken', D, '  @ValidateIf((_dto, value) => value !== undefined)\n  @IsISO8601', '  @IsOptional()\n  @IsISO8601'],
  ['order by logged_at instead of date', H, "[{ date: 'desc' }, { logged_at: 'desc' }, { id: 'desc' }]", "[{ logged_at: 'desc' }, { id: 'desc' }]"],
  ['no order by logged_at within a day', H, "{ date: 'desc' }, { logged_at: 'desc' }", "{ date: 'desc' }"],
  ['no order by id', H, ", { id: 'desc' }]", ']'],
  [
    'the trend read from the signal', H, 'const deltas = rows\n      .slice(0, WEIGHT_TREND_SAMPLE)\n      .filter((r) => r.date >= since)\n      // The first weigh-in ever has none before it and counts 0.\n      .map((r, i) => r.weight_lbs - (rows[i + 1] ?? r).weight_lbs);',
    "const deltas = (await this.prisma.clientSignal.findMany({ where: { user_id: userId, signal_type: 'weight_logged', recorded_at: { gte: since } }, orderBy: { recorded_at: 'desc' }, take: 3, select: { value: true } })).map((r) => r.value);\n    void rows;",
  ],
  ['user_id out of the trend', H, 'where: { user_id: userId, date: { lte', 'where: { date: { lte'],
  ['three rows, not four', H, 'take: WEIGHT_TREND_SAMPLE + 1', 'take: WEIGHT_TREND_SAMPLE'],
  ['no 14 days', H, '.filter((r) => r.date >= since)', ''],
  ['14 days by the hour', H, 'since.setUTCHours(0, 0, 0, 0);', ''],
  ['a day to come counts', H, ', date: { lte: new Date(now.getTime() + (14 / 24) * DAY_MS) }', ''],
];

it('breaks', () => {
  const out: string[] = [];
  const run = (label: string) => {
    const r = spawnSync(
      'npx',
      ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/b.json', 'test/weight.service.spec.ts', 'test/ptm-heuristic.service.spec.ts'],
      { encoding: 'utf8' },
    );
    const j = JSON.parse(fs.readFileSync('/tmp/b.json', 'utf8'));
    fs.unlinkSync('/tmp/b.json');
    const red = j.testResults.flatMap((t: any) => t.assertionResults).filter((a: any) => a.status === 'failed');
    const load = j.testResults.filter((t: any) => t.assertionResults.length === 0).map((t: any) => t.message.slice(0, 600));
    out.push(`BRK ${label} | exit ${r.status} | ${red.length} red of ${j.numTotalTests} | ${red.map((a: any) => a.title).join(' ;; ')} ${load.join('')}`);
  };
  run('none');
  for (const [label, file, from, to] of breaks) {
    const src = fs.readFileSync(file, 'utf8');
    if (src.split(from).length !== 2) {
      out.push(`BRK ${label} | NOT APPLIED ${src.split(from).length - 1}`);
      continue;
    }
    fs.writeFileSync(file, src.replace(from, () => to));
    run(label);
    fs.writeFileSync(file, src);
  }
  process.stdout.write(out.join('\n') + '\n');
}, 1_200_000);
