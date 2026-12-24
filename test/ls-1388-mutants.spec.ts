import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

const NOTICE = 'src/workout-builder/workout-change-notice.ts';
const SAVE = 'src/workout-builder/plan-days.service.ts';
const EDITS = 'src/workout-builder/plan-day-edits.ts';
const HELD = 'src/notifications/push/held-push-source.ts';
const MUTANTS: [string, string, string, string][] = [
  ['m0 nothing changed', NOTICE, 'const OPEN_MAX = 200;', 'const OPEN_MAX = 200;'],
  ['m1 a known key hands out a day too', SAVE, 'if (isKnownKey(day.edits, key)) return answer(a, [id]);', 'if (isKnownKey(day.edits, key)) return answer(a, [id], dayText(day.rows, day.note));'],
  ['m2 a save without a change hands out a day', SAVE, 'if (!exercises && !noted) return answer(a, []);', 'if (!exercises && !noted) return answer(a, [], dayText(day.rows, day.note));'],
  ['m3 the day after instead of the day before', SAVE, 'dayText(day.rows, day.note));\n    });', 'dayText(next.rows, note));\n    });'],
  ['m4 the ten minutes for any workout', NOTICE, 'where: { ...own, deep_link: link, created_at: { gte: since } }', 'where: { ...own, created_at: { gte: since } }'],
  ['m5 any waiting notice of this client counts', NOTICE, "where: { user_id: clientId, collapse_key: `${own.kind}:${link}`, status: 'pending' }", "where: { user_id: clientId, status: 'pending' }"],
  ['m6 a sent one counts as waiting', NOTICE, "collapse_key: `${own.kind}:${link}`, status: 'pending' }", 'collapse_key: `${own.kind}:${link}` }'],
  ['m7 the days are not sorted', NOTICE, 'days.map((a) => a.day).sort()', 'days.map((a) => a.day)'],
  ['m8 the later of two', NOTICE, 'const changed = days.find(', 'const changed = [...days].reverse().find('],
  ['m9 today counts as over', NOTICE, 'dayOf) < today) return false;', 'dayOf) <= today) return false;'],
  ['m10 the push of any client', NOTICE, 'client_id: clientId, completed_at: null, skipped_at: null },\n      client', 'completed_at: null, skipped_at: null },\n      client'],
  ['m11 the note left out of the day', EDITS, 'JSON.stringify([read, note?.trim() || null])', 'JSON.stringify([read])'],
  ['m12 the swap choices left out of the day', EDITS, '    r.superset_group_id,\n    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,', '    r.superset_group_id,\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,'],
  ['m13 the superset left out of the day', EDITS, '    r.superset_group_id,\n    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,', '    alternativesOf(r) ?? [],\n  ]);\n  return createHash(\'sha256\')\n    .update(JSON.stringify([read,'],
  ['m14 a failed read counts as over', HELD, "  } catch {\n    return 'unread';", "  } catch {\n    return 'ended';"],
  ['m15 the source is not asked', HELD, 'source.workoutUpdated &&\n      !(await', 'false &&\n      !(await'],
  ['m16 the save waits for the notice', SAVE, 'void tellWorkoutChange(', 'await tellWorkoutChange('],
  ['m17 the zone of the worker is Pacific', NOTICE, "(await resolveRecipientTimeZone(prisma, clientId)) ?? 'America/Los_Angeles'", "'America/Los_Angeles'"],
  ['m18 the kind left out of NO_COLUMN_KINDS', 'src/notifications/push/push-preferences.ts', "  'workout_updated',\n", ''],
  ['m19 the kind left out of the channel', 'src/notifications/push/push-channels.ts', '    kind === NotificationKind.WORKOUT_UPDATED ||\n', ''],
  ['m20 the kind left out of the tap', 'src/notifications/notifications.service.ts', "'workout_updated', ", ''],
  ['m21 the kind left out of the lock screen', 'src/notifications/push/lock-screen-copy.ts', '[NotificationKind.WORKOUT_UPDATED]', "['workout_updated_x']"],
];
const SPECS = ['test/plan-days-tell-be.spec.ts'];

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
    spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', `--outputFile=${out}`, ...SPECS], { encoding: 'utf8' });
    const r = JSON.parse(readFileSync(out, 'utf8'));
    red = r.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    counts = `${r.numFailedTests} failed, ${r.numPassedTests} passed, ${r.numRuntimeErrorTestSuites} did not run`;
  } finally {
    writeFileSync(file, kept);
  }
  process.stdout.write(`MUTANT ${what}: ${counts}: ${red.slice(0, 4).join(' | ')}\n`);
}, 120_000);
