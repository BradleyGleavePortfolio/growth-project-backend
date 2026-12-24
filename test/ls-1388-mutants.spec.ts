import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

const NOTICE = 'src/workout-builder/workout-change-notice.ts';
const SAVE = 'src/workout-builder/plan-days.service.ts';
const EDITS = 'src/workout-builder/plan-day-edits.ts';
const HELD = 'src/notifications/push/held-push-source.ts';
const MUTANTS: [string, string, string, string][] = [
  ['m0 nothing changed', NOTICE, 'const OPEN_MAX = 200;', 'const OPEN_MAX = 200;'],
  ['m5 any waiting notice of this client counts', NOTICE, "where: { user_id: clientId, collapse_key: `${own.kind}:${link}`, status: 'pending' }", "where: { user_id: clientId, status: 'pending' }"],
  ['m7 the days are not sorted', NOTICE, 'days.map((a) => a.day).sort()', 'days.map((a) => a.day)'],
  ['m12 the swap choices left out of the day', EDITS, '    r.superset_group_id,\n    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,', '    r.superset_group_id,\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,'],
  ['m13 the superset left out of the day', EDITS, '    r.superset_group_id,\n    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,', '    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,'],
  ['m16 the save waits for the notice', SAVE, 'void tellWorkoutChange(', 'await tellWorkoutChange('],
  ['m17 the zone of the worker is Pacific', NOTICE, "(await resolveRecipientTimeZone(prisma, clientId)) ?? 'America/Los_Angeles'", "'America/Los_Angeles'"],
  ['m18 the kind left out of NO_COLUMN_KINDS', 'src/notifications/push/push-preferences.ts', "  'workout_updated',\n", ''],
  ['fix of C1: told only when the day reads differently', SAVE, "[id], dayText(day.rows, day.note));\n    });", "[id], dayText(day.rows, day.note) === dayText(next.rows, note) ? undefined : dayText(day.rows, day.note));\n    });"],
];
const COVER = ['test/plan-days-tell-be.spec.ts', 'test/dunning-kind-fix-notification-kinds.spec.ts', 'test/fr-1192-send-time-rechecks.spec.ts', 'test/plan-day-edits.spec.ts', 'src/notifications/__tests__/sender-registry.spec.ts', 'test/push-lock-screen-copy.spec.ts'];
const MINE = ['test/ls-1388-r1.spec.ts'];

describe.each([['covering', COVER], ['LS', MINE]])('%s', (set, specs) => {
it.each(MUTANTS)('%s', (what, file, from, to) => {
  const kept = readFileSync(file, 'utf8');
  const parts = kept.split(from);
  if (parts.length !== 2) {
    process.stdout.write(`MUTANT ${what}: NOT APPLIED (${parts.length - 1} places)\n`);
    throw new Error('not applied');
  }
  const out = '/tmp/ls-mutant.json';
  rmSync(out, { force: true });
  let red: string[] = [];
  let counts = '';
  try {
    writeFileSync(file, parts.join(to));
    spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...specs], { encoding: 'utf8' });
    const r = JSON.parse(readFileSync(out, 'utf8'));
    red = r.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    counts = `${r.numFailedTests} failed, ${r.numPassedTests} passed, ${r.numRuntimeErrorTestSuites} did not run`;
  } finally {
    writeFileSync(file, kept);
  }
  process.stdout.write(`MUTANT ${set} ${what}: ${counts}: ${red.slice(0, 4).join(' | ')}\n`);
}, 120_000);
});
