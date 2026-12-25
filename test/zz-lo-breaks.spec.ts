// LO breaks, throwaway: each break is put into the source, the named suites run in a child, the source is put back.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const OWN = ['test/soreness-unasked.spec.ts'];
const SHARE = [...OWN, 'test/c8s-weigh-ins-coach-reads.spec.ts', 'test/coach-consent-gating.spec.ts', 'test/check-ins.service.spec.ts', 'test/coach-timeline.spec.ts'];
type Break = { name: string; file: string; from?: string; to: string; run: string[] };
const NEW = 'src/insights/zz-new-reader.ts';
const BREAKS: Break[] = [
  { name: 'K0 nothing broken', file: '', to: '', run: SHARE },
  { name: 'K1 Roman facts no longer read the column', file: 'src/roman/context/roman-client-context.service.ts', from: '          soreness: true,\n', to: '', run: OWN },
  { name: 'K2 read_history no longer reads the column', file: 'src/roman/memory/roman-timeline.reader.ts', from: '        soreness: true,\n', to: '', run: OWN },
  { name: 'K3 workout program no longer reads the column', file: 'src/ai/context/workout-context.service.ts', from: 'energy: true, soreness: true, sleep_hours', to: 'energy: true, sleep_hours', run: OWN },
  { name: 'K4 the app answer loses the field', file: 'src/check-ins/soreness.ts', from: 'return { ...row, soreness: askedSoreness(row.soreness) };', to: 'const { soreness: _gone, ...rest } = row; return rest as never;', run: OWN },
  { name: 'K5 timeline events from the stored rows', file: 'src/coach/coach.service.ts', from: "...checkIns.map((c) => ({ type: 'check_in'", to: "...sharedCheckIns.map((c) => ({ type: 'check_in'", run: SHARE },
  { name: 'K6 the one-day list from the stored row', file: 'src/check-ins/check-ins.service.ts', from: 'const [dayRow] = rows;', to: 'const [dayRow] = stored;', run: OWN },
  { name: 'K7 the coach list forgets the Weigh-ins switch', file: 'src/check-ins/check-ins.service.ts', from: 'checkInForApp(weightIfShared(row, weighIns))', to: 'checkInForApp(row)', run: SHARE },
  { name: 'K8 the timeline forgets the Weigh-ins switch', file: 'src/coach/coach.service.ts', from: 'checkInForApp(weightIfShared(c, flags.bodyMetrics))', to: 'checkInForApp(c)', run: SHARE },
  { name: 'K9 an edit of the day writes 0 over an answer', file: 'src/check-ins/check-ins.service.ts', from: '      update: updateData,', to: '      update: { ...updateData, soreness: 0 },', run: OWN },
  { name: 'K10 the insight takes the newest soreness for every day', file: 'src/ai/context/client-context.service.ts', from: 'sorenessForModel(c.soreness)', to: 'sorenessForModel(checkIns[0].soreness)', run: OWN },
  { name: 'K11 the older text tells it', file: 'src/ai/client-ai-context.service.ts', from: "sleep_h=${c.sleep_hours ?? '?'}`", to: "sleep_h=${c.sleep_hours ?? '?'}, soreness=${c.soreness ?? 0}`", run: OWN },
  { name: 'K12 a new file: groupBy with _max of the field', file: NEW, to: "import type { PrismaService } from '../prisma.service';\nexport const worst = (prisma: PrismaService) => prisma.checkIn.groupBy({ by: ['user_id'], _max: { soreness: true } });\n", run: OWN },
  { name: 'K13 a new file: raw SQL that names the column', file: NEW, to: "import type { PrismaService } from '../prisma.service';\nexport const latest = (prisma: PrismaService, id: string) => prisma.$queryRaw<Array<Record<string, unknown>>>`SELECT \"date\", \"soreness\" FROM \"CheckIn\" WHERE \"user_id\" = ${id} ORDER BY \"date\" DESC LIMIT 7`;\n", run: OWN },
  { name: 'K14 a new file: raw SQL, whole rows', file: NEW, to: "import type { PrismaService } from '../prisma.service';\nexport const latest = (prisma: PrismaService, id: string) => prisma.$queryRaw<Array<Record<string, unknown>>>`SELECT * FROM \"CheckIn\" WHERE \"user_id\" = ${id}`;\n", run: OWN },
  { name: 'K15 a new file: whole rows, the call broken over two lines', file: NEW, to: "import type { PrismaService } from '../prisma.service';\nexport const latest = (prisma: PrismaService, id: string) =>\n  prisma.checkIn\n    .findMany({ where: { user_id: id }, take: 7 })\n    .then((rows) => JSON.stringify(rows))\n    .catch(() => '[]');\n", run: OWN },
  { name: 'K16 a new file: whole rows on one line', file: NEW, to: "import type { PrismaService } from '../prisma.service';\nexport const latest = (prisma: PrismaService, id: string) => prisma.checkIn.findMany({ where: { user_id: id }, take: 7 });\n", run: OWN },
];

describe('LO breaks', () => {
  it.each(BREAKS.map((b) => [b.name, b] as const))('%s', (_n, b) => {
    const before = b.from !== undefined ? readFileSync(b.file, 'utf8') : null;
    if (before !== null) {
      expect(before.split(b.from as string)).toHaveLength(2);
      writeFileSync(b.file, before.replace(b.from as string, () => b.to));
    } else if (b.file) {
      expect(existsSync(b.file)).toBe(false);
      writeFileSync(b.file, b.to);
    }
    try {
      rmSync('/tmp/lo-out.json', { force: true });
      const r = spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', '--outputFile=/tmp/lo-out.json', ...b.run], { encoding: 'utf8', timeout: 240_000 });
      const out = JSON.parse(readFileSync('/tmp/lo-out.json', 'utf8'));
      const red = out.testResults.flatMap((s: { name: string; message: string; assertionResults: Array<{ status: string; fullName: string }> }) => {
        const bad = s.assertionResults.filter((a) => a.status === 'failed').map((a) => `${s.name.split('/test/')[1]} > ${a.fullName}`);
        return s.assertionResults.length ? bad : [`${s.name.split('/test/')[1]} DID NOT START ${s.message.slice(0, 600)}`];
      });
      process.stdout.write(`\nLOBREAK ${b.name} | exit ${r.status} | passed ${out.numPassedTests} failed ${out.numFailedTests}\n${red.slice(0, 14).map((x: string) => `LOBREAK    ${x}`).join('\n')}\n`);
      if (!b.file) expect(out.numFailedTests).toBe(0);
    } finally {
      if (before !== null) writeFileSync(b.file, before);
      else if (b.file) rmSync(b.file, { force: true });
    }
  }, 260_000);
});
