// LO lens, throwaway: ten changed lines broken one at a time, in place, and the suites of this change run on each.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
jest.setTimeout(1_200_000);
const CTX = 'src/roman/context/roman-client-context.service.ts';
const TL = 'src/roman/memory/roman-timeline.reader.ts';
const TOOL = 'src/roman/tools/roman-read-tools.ts';
const ADJ = 'src/roman-adjust/roman-adjust.service.ts';
const TURN = 'src/copilot/copilot-turn.ts';
const WEEK = 'src/copilot/copilot.service.ts';
const BREAKS: [string, string, string, string][] = [
  ['view: the past read is not turned round', CTX, 'plannedWithin([...historyRows].reverse(), localDay, d14, today).reverse()', 'plannedWithin(historyRows, localDay, d14, today).reverse()'],
  ['view: today is not in the past window', CTX, 'localDay, d14, today).reverse()', 'localDay, d14, addDays(today, -1)).reverse()'],
  ['view: a cut read passes as whole', CTX, 'coming.length <= maxComing && upcomingRows.length <= maxComing + added', 'coming.length <= maxComing'],
  ['timeline: today counts as missed', TL, '} else if (dayOf(r.scheduled_for) < today) {', '} else if (dayOf(r.scheduled_for) <= today) {'],
  ['timeline: a horizon of 9 hours, not 14', TL, '14 * 3_600_000', '9 * 3_600_000'],
  ['timeline: no hours off the horizon', TL, '- 14 * 3_600_000', '- 0'],
  ['tool: every event at 00:00 loses its time', TOOL, "e.kind === 'workout_missed' && out.time === '00:00'", "out.time === '00:00'"],
  ['proposals: a real moment past three days', ADJ, 'isPlainDate(a.scheduled_for) || a.scheduled_for <= horizon', 'isPlainDate(a.scheduled_for) || a.scheduled_for > new Date(0)'],
  ['proposals: a waiting one closes a day late', ADJ, 'plannedDay(a.scheduled_for, localDay) < localDay(now)', 'plannedDay(a.scheduled_for, localDay) < localDay(new Date(dayAgo))'],
  ['proposals: the weekday in the zone of the client', ADJ, "isPlainDate(cur.scheduled_for) ? 'UTC' : tz", 'tz'],
  ['week: Monday to Saturday', WEEK, 'addDays(monday, 6)', 'addDays(monday, 5)'],
  ['move: 12:00 UTC also where it is the next day', TURN, 'isPlainDate(s.at) && localDay(noon) === a.to ? noon : moved', 'isPlainDate(s.at) ? noon : moved'],
  ['move: the shift from the local day', TURN, 'Date.parse(`${plannedDay(s.at, localDay)}T00:00:00Z`)', 'Date.parse(`${localDay(s.at)}T00:00:00Z`)'],
  ['move: a plain date only inside the two moments', TURN, 'isPlainDate(at) || (at >= from && at <= to)', 'at >= from && at <= to'],
];
const SUITES = ['test/roman-which-day.spec.ts', 'test/copilot/copilot-turn.spec.ts', 'test/roman-adjust/roman-adjust.service.spec.ts', 'test/roman/tools/roman-read-tools.spec.ts', 'test/roman/r11-timeline-reader.spec.ts'];
const said: string[] = [];
afterAll(() => process.stdout.write(`\n${said.map((s) => `BRK| ${s}`).join('\n')}\n`));
function run(): string[] {
  const file = `/tmp/lo-${Date.now()}.json`;
  try {
    execFileSync('node', ['node_modules/jest/bin/jest.js', '--ci', '--runInBand', '--json', `--outputFile=${file}`, ...SUITES], { stdio: 'ignore', env: { ...process.env, JEST_WORKER_ID: '' } });
  } catch { /* red is the point */ }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  return [`${r.numPassedTests} green ${r.numFailedTests} red of ${r.numTotalTests}, ${r.numTotalTestSuites} suites`, ...r.testResults.flatMap((t: any) => [...(t.assertionResults.length ? [] : [`SUITE DIED ${t.name}`]), ...t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.fullName)])];
}
it('each break, and what turns red', () => {
  const [clean, ...none] = run();
  said.push(`unbroken: ${clean} ${none.join(' ; ')}`);
  for (const [name, file, was, now] of BREAKS) {
    const src = readFileSync(file, 'utf8');
    if (src.split(was).length !== 2) { said.push(`${name}: LINE NOT FOUND ONCE`); continue; }
    try {
      writeFileSync(file, src.replace(was, () => now));
      const [count, ...red] = run();
      said.push(`${name}: ${red.length ? 'RED' : 'STAYS GREEN'}, ${count}: ${red.slice(0, 4).join(' ; ').slice(0, 420)}`);
    } finally { writeFileSync(file, src); }
  }
});
