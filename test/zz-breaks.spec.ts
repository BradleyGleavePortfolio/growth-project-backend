// Throwaway, never merged: undoes each changed line once and runs the new suite against it.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
jest.setTimeout(240_000);
const RULE = 'src/check-ins/soreness.ts';
const SVC = 'src/check-ins/check-ins.service.ts';
const SLEEP = 'src/insights/holistic-insights.service.ts';
type Swap = [file: string, from: string, to: string];
const B: Array<[string, Swap[]]> = [
  ['r1 the rule lets every number through', [[RULE, "return typeof stored === 'number' && Number.isInteger(stored) && stored >= 1 && stored <= 5\n    ? stored\n    : null;", 'return stored ?? null;']]],
  ['r2 a broken number is an answer', [[RULE, ' && Number.isInteger(stored)', '']]],
  ['r3 0 is an answer', [[RULE, 'stored >= 1', 'stored >= 0']]],
  ['r4 1 is not an answer', [[RULE, 'stored >= 1', 'stored > 1']]],
  ['r5 6 is an answer', [[RULE, 'stored <= 5', 'stored <= 6']]],
  ['r6 5 is not an answer', [[RULE, 'stored <= 5', 'stored < 5']]],
  ['r7 a model gets null in place of nothing', [[RULE, 'return soreness === null ? {} : { soreness };', 'return { soreness } as never;']]],
  ['r8 the app gets the stored number', [[RULE, 'return { ...row, soreness: askedSoreness(row.soreness) };', 'return row;']]],
  ['c1 Roman facts as before', [['src/roman/context/roman-client-context.service.ts', '...sorenessForModel(c.soreness)', 'soreness: c.soreness ?? null']]],
  ['c2 read_history as before', [['src/roman/memory/roman-timeline.reader.ts', 'askedSoreness(r.soreness)', 'r.soreness ?? null']]],
  ['c3 the weekly insight as before', [['src/ai/context/client-context.service.ts', '...sorenessForModel(c.soreness)', 'soreness: c.soreness']]],
  ['c4 the workout program as before', [['src/ai/context/workout-context.service.ts', '...sorenessForModel(c.soreness)', 'soreness: c.soreness ?? null']]],
  ['c5 the older context as before', [['src/ai/client-ai-context.service.ts', 'askedSoreness(c.soreness)', 'c.soreness']]],
  ['c6 the coach timeline as before', [['src/coach/coach.service.ts', 'checkInForApp(weightIfShared(c, flags.bodyMetrics))', 'weightIfShared(c, flags.bodyMetrics)']]],
  ['c7 the answer to POST as before', [[SVC, '...checkInForApp(row), streak', '...row, streak']]],
  ['c8 the list as before', [[SVC, 'stored.map((row) => checkInForApp(row))', 'stored']]],
  ['c9 one check-in as before', [[SVC, "    return checkInForApp(row);\n", '    return row;\n']]],
  ['c10 the list for the coach as before', [[SVC, 'checkInForApp(weightIfShared(row, weighIns))', 'weightIfShared(row, weighIns)']]],
  ['w1 the writer stores no number', [[SVC, '        soreness: 0,\n', '']]],
  ['w2 the writer stores 3', [[SVC, '        soreness: 0,\n', '        soreness: 3,\n']]],
  ['x1 the account export changes the number', [['src/users/account.service.ts', '      check_ins: checkIns,', '      check_ins: checkIns.map((c) => ({ ...c, soreness: null })),']]],
  ['x2 the file export changes the number', [['src/data-export/data-export.service.ts', '      check_ins: checkIns,', '      check_ins: checkIns.map((c: object) => ({ ...c, soreness: null })),']]],
  ['g1 a new file names the field', [['src/check-ins/zz-new.ts', '', 'export const say = (r: { soreness: number }) => r.soreness;\n']]],
  ['g2 a new file reads whole rows', [['src/check-ins/zz-new.ts', '', 'export const all = (p: any) => p.checkIn.findMany({ where: {} });\n']]],
  ['g3 a new file takes whole rows with the client', [['src/check-ins/zz-new.ts', '', 'export const all = (p: any) => p.user.findMany({ include: { check_ins: true } });\n']]],
  ['m1 Roman facts lose a given sleep of 0', [['src/roman/context/roman-client-context.service.ts', '      sleep_hours: c.sleep_hours ?? null,\n      notes: clamp(c.notes, 140)', '      sleep_hours: c.sleep_hours || null,\n      notes: clamp(c.notes, 140)']]],
  ['m2 the workout program makes a missing energy 0', [['src/ai/context/workout-context.service.ts', 'energy: c.energy ?? null', 'energy: c.energy ?? 0']]],
  ['m3 the older text writes 0 for a missing mood', [['src/ai/client-ai-context.service.ts', "mood=${c.mood ?? '?'}", 'mood=${c.mood ?? 0}']]],
  ['m4 the report makes a missing mood 0', [['src/admin/reports/transformation-scorecard.service.ts', 'latestCheckIn?.mood ?? null', 'latestCheckIn?.mood ?? 0']]],
  ['m5 the message for a client at risk rates 0', [['src/coach/command-center/churn-intervention.service.ts', "ctx.recentCheckIn.energy ?? 'not rated'", 'ctx.recentCheckIn.energy ?? 0']]],
  ['m6 the sleep insight counts a missing night as 0', [[SLEEP, '        sleep_hours: { not: null },\n', ''], [SLEEP, "      .filter((c) => typeof c.sleep_hours === 'number')\n", ''], [SLEEP, 'value: c.sleep_hours as number', 'value: c.sleep_hours ?? 0']]],
  ['m7 the sleep insight drops a given 0', [[SLEEP, ".filter((c) => typeof c.sleep_hours === 'number')", '.filter((c) => c.sleep_hours)']]],
];
const run = () => {
  const r = spawnSync('npx', ['jest', '--ci', 'test/soreness-unasked.spec.ts'], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const red = [...new Set([...out.matchAll(/^ {2}● (.*)$/gm)].map((m) => m[1]))];
  return { code: r.status, red, tests: /^Tests:.*$/m.exec(out)?.[0] ?? 'no result' };
};
const say = (line: string) => process.stdout.write(`BREAK ${line}\n`);
let sound = false;
it('with nothing undone the suite is green', () => {
  const r = run();
  say(`none | ${r.tests} | ${r.red.slice(0, 3).join(' ;; ')}`);
  sound = r.code === 0 && / 126 passed/.test(r.tests);
  expect(r.code).toBe(0);
});
it.each(B)('%s', (name, swaps) => {
  if (!sound) throw new Error('the suite is not green with nothing undone');
  const was = new Map<string, string | null>();
  try {
    for (const [file, from, to] of swaps) {
      if (from === '') {
        was.set(file, null);
        writeFileSync(file, to);
        continue;
      }
      const s = readFileSync(file, 'utf8');
      if (!was.has(file)) was.set(file, s);
      if (s.split(from).length !== 2) throw new Error(`${file}: ${s.split(from).length - 1} times: ${from}`);
      writeFileSync(file, s.replace(from, () => to));
    }
    const r = run();
    say(`${name} | ${r.tests} | ${r.red.slice(0, 3).join(' ;; ')}`);
    expect(r.code).not.toBe(0);
    expect(r.tests).toMatch(/failed.* 126 total/);
  } finally {
    for (const [file, s] of was) if (s === null) rmSync(file); else writeFileSync(file, s);
  }
});
