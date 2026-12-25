// Throwaway, never merged: LS seat, own breaks.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
jest.setTimeout(300_000);
const RULE = 'src/check-ins/soreness.ts';
const SVC = 'src/check-ins/check-ins.service.ts';
const ROMAN = 'src/roman/context/roman-client-context.service.ts';
const TL = 'src/roman/memory/roman-timeline.reader.ts';
const WK = 'src/ai/context/workout-context.service.ts';
const OLDER = 'src/ai/client-ai-context.service.ts';
const NEW = 'src/check-ins/zz-new.ts';
type Swap = [file: string, from: string, to: string];
const B: Array<[string, Swap[]]> = [
  ['L1 coach list forgets the Weigh-ins switch', [[SVC, 'checkInForApp(weightIfShared(row, weighIns))', 'checkInForApp(row)']]],
  ['L2 coach timeline forgets the Weigh-ins switch', [['src/coach/coach.service.ts', 'checkInForApp(weightIfShared(c, flags.bodyMetrics))', 'checkInForApp(c)']]],
  ['L3 an edit of the day writes 0 over an answer', [[SVC, '      update: updateData,', '      update: { ...updateData, soreness: 0 },']]],
  ['L4 the one-day read answers with the stored row', [[SVC, 'const [dayRow] = rows;', 'const [dayRow] = stored;']]],
  ['L5 the workout program no longer reads the field', [[WK, 'select: { energy: true, soreness: true, sleep_hours: true }', 'select: { energy: true, sleep_hours: true }']]],
  ['L6 Roman facts no longer read the field', [[ROMAN, '          soreness: true,\n', '']]],
  ['L7 read_history no longer reads the field', [[TL, '        soreness: true,\n', '']]],
  ['L8 the app gets no field at all', [[RULE, 'return { ...row, soreness: askedSoreness(row.soreness) };', 'const { soreness: _s, ...rest } = row; return rest as never;']]],
  ['L9 every answer is lost', [[RULE, '    ? stored\n', '    ? null\n']]],
  ['L10 not asked reads as 3', [[RULE, '    : null;', '    : 3;']]],
  ['L11 the reply to POST loses the streak', [[SVC, 'return { ...checkInForApp(row), streak: recent && this.streakOn(recent, day) };', 'return { ...checkInForApp(row) };']]],
  ['L12 the tool stops leaving out null', [['src/roman/tools/roman-read-tools.ts', 'if (v !== null && !(k in out)) out[k] = v;', 'if (!(k in out)) out[k] = v;']]],
  ['L13 the older text names a soreness', [[OLDER, "sleep_h=${c.sleep_hours ?? '?'}`", "sleep_h=${c.sleep_hours ?? '?'}, soreness=${c.soreness ?? 0}`"]]],
  ['G1 new file, whole rows, as the formatter writes it', [[NEW, '', "export const all = (p: any) =>\n  p.checkIn\n    .findMany({ where: {}, orderBy: { date: 'desc' }, take: 7 })\n    .catch(() => []);\n"]]],
  ['G2 new file, whole rows from a named table', [[NEW, '', 'export const all = ({ checkIn }: any) => checkIn.findMany({ where: {} });\n']]],
  ['G3 new file, whole rows by raw SQL', [[NEW, '', 'export const all = (p: any) => p.$queryRaw`SELECT * FROM "CheckIn"`;\n']]],
  ['G4 a second reader in a file already on the list', [[ROMAN, '      sleep_hours: c.sleep_hours ?? null,\n      notes: clamp(c.notes, 140)', '      soreness_raw: (c as any).soreness,\n      sleep_hours: c.sleep_hours ?? null,\n      notes: clamp(c.notes, 140)']]],
  ['G5 a second whole read in the timeline reader, field named', [[TL, "const DAY_MS = 86_400_000;", "const DAY_MS = 86_400_000;\nexport const told = (r: any) => `soreness ${r.soreness}`;"]]],
  ['G6 new file, the average of the column', [[NEW, '', 'export const avg = (p: any) => p.checkIn.aggregate({ _avg: { soreness: true } });\n']]],
  ['G7 new file, whole rows, one line', [[NEW, '', 'export const all = (p: any) => p.checkIn.findMany({ where: {}, omit: { notes: true } });\n']]],
];
const SPECS = ['test/soreness-unasked.spec.ts', 'test/c8s-weigh-ins-coach-reads.spec.ts', 'test/check-ins.service.spec.ts'];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...SPECS], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const red = [...new Set([...out.matchAll(/^ {2}● (.*)$/gm)].map((m) => m[1]))];
  return { code: r.status, red, tests: /^Tests:.*$/m.exec(out)?.[0] ?? 'no result' };
};
let sound = false;
it('NONE', () => {
  const r = run();
  sound = r.code === 0;
  expect(`${r.code} ${r.tests}`).toMatch(/^0 /);
});
it.each(B)('%s', (_name, swaps) => {
  if (!sound) throw new Error('not green with nothing undone');
  const was = new Map<string, string | null>();
  try {
    for (const [file, from, to] of swaps) {
      if (from === '') { was.set(file, null); writeFileSync(file, to); continue; }
      const s = readFileSync(file, 'utf8');
      if (!was.has(file)) was.set(file, s);
      if (s.split(from).length !== 2) throw new Error(`${file}: ${s.split(from).length - 1} times: ${from}`);
      writeFileSync(file, s.replace(from, () => to));
    }
    const r = run();
    // A break that stays green fails here, so the lane names it.
    process.stdout.write(`● BREAK ${_name} | ${r.tests} | ${r.red.slice(0, 2).join(' ;; ')}\n`);
    expect(r.code).not.toBe(0);
  } finally {
    for (const [file, s] of was) if (s === null) rmSync(file); else writeFileSync(file, s);
  }
});
