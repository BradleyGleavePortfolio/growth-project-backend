import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
const N = 'src/workout-builder/workout-change-notice.ts';
const M: Array<[string, string, string, string]> = [
  ['any changed day tells', N, 'a.day === first && a.before', '!!a.before'],
  ['days not sorted', N, 'days.map((a) => a.day).sort()', 'days.map((a) => a.day)'],
  ['window 12 minutes', N, '10 * 60_000', '12 * 60_000'],
  ['window 8 minutes', N, '10 * 60_000', '8 * 60_000'],
  ['waiting push not looked for', N, 'if (told || waits) return;', 'if (told) return;'],
  ['a day that is today is over', N, 'dayOf) < today', 'dayOf) <= today'],
  ['put back is not seen', N, '=== was) return false', "=== 'x') return false"],
  ['push before the row fails', N, "channel: 'inapp',", "channel: 'push',"],
  ['worker zone fallback', N, "?? 'America/Los_Angeles'", "?? 'Asia/Tokyo'"],
  ['the note is not part of the day', 'src/workout-builder/plan-day-edits.ts', '[read, note?.trim() || null]', '[read, null]'],
  ['order of superset and swaps left out', 'src/workout-builder/plan-day-edits.ts', '    r.superset_group_id,\n    alternativesOf(r) ?? [],\n  ]);\n  return createHash', '  ]);\n  return createHash'],
  ['a repeat counts as a change', 'src/workout-builder/plan-days.service.ts', 'return answer(a, [id]);', 'return answer(a, [id], dayText(day.rows, day.note));'],
  ['the save waits for the notice', 'src/workout-builder/plan-days.service.ts', 'void tellWorkoutChange(', 'await tellWorkoutChange('],
  ['the tap opens the list', 'src/notifications/notifications.service.ts', "'workout_updated', ", ''],
  ['an empty name', 'src/workout-builder/program-name.ts', 'own.trim() ? own : name', 'own'],
  ['any text is read back as was', 'src/notifications/push/held-push-source.ts', 'was && DAY_TEXT.test(was)', 'was'],
];
it.each(M)('%s', (name, file, from, to) => {
  const text = readFileSync(file, 'utf8');
  expect(text.split(from).length).toBe(2);
  writeFileSync(file, text.replace(from, () => to));
  try {
    const out: string[] = [];
    for (const spec of ['test/plan-days-tell-be.spec.ts', 'test/lo-tell.spec.ts']) {
      const r = spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', spec], { encoding: 'utf8', maxBuffer: 1 << 28 });
      const at = r.stdout.indexOf('{"num');
      const json = JSON.parse(r.stdout.slice(at));
      const red = json.testResults.flatMap((t: any) => t.assertionResults).filter((t: any) => t.status === 'failed').map((t: any) => t.title.slice(0, 70));
      out.push(`${spec.includes('lo-') ? 'mine' : 'theirs'} ${json.numFailedTests} red of ${json.numTotalTests}${json.numRuntimeErrorTestSuites ? ' SUITE ERROR' : ''} [${red.slice(0, 4).join(' ; ')}]`);
    }
    console.log(`● MUT ${name}: ${out.join(' | ')}`);
  } finally {
    writeFileSync(file, text);
  }
}, 240_000);
