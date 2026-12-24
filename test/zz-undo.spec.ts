/** Throwaway: undoes one line at a time and runs the covering suites. Never merged. */
import { execSync } from 'child_process';
import { readFileSync, writeFileSync, writeSync } from 'fs';
const [P, W, N] = ['src/notifications/push/', 'src/workout-builder/', 'src/workout-builder/workout-change-notice.ts'];
const TELL = 'test/plan-days-tell-be.spec.ts';
const LISTS = 'src/notifications/__tests__/sender-registry.spec.ts test/dunning-kind-fix-notification-kinds.spec.ts test/fr-1192-send-time-rechecks.spec.ts';
const UNDO: [string, string, string, string, string?][] = [
  ['kind: preferences', P + 'push-preferences.ts', "  'workout_updated',\n", '', TELL + ' ' + LISTS],
  ['kind: channel', P + 'push-channels.ts', '    kind === NotificationKind.WORKOUT_UPDATED ||\n', '', TELL + ' ' + LISTS],
  ['kind: lock screen words', P + 'lock-screen-copy.ts', "    title: 'Workout updated',", "    title: 'New workout',"],
  ['kind: tap', 'src/notifications/notifications.service.ts', "'workout_updated', ", ''],
  ['kind: its name', 'src/notifications/notification-kind.ts', "'workout_updated'", "'workout_changed'"],
  ['save: tells nobody', W + 'plan-days.service.ts', 'if (was) {', 'if (was === null) {'],
  ['save: a repeated key counts', W + 'plan-days.service.ts', 'return answer(a, [id]);', 'return answer(a, [id], dayText(day.rows, day.note));'],
  ['save: no change counts', W + 'plan-days.service.ts', 'return answer(a, []);', 'return answer(a, [], dayText(day.rows, day.note));'],
  ['save: the day after, not before', W + 'plan-days.service.ts', '[id], dayText(day.rows, day.note));\n    });', '[id], dayText(next.rows, note));\n    });'],
  ['notice: waiting push not looked for', N, 'if (told || waits) return;', 'if (told || !waits === null) return;'],
  ['notice: last ten minutes not looked for', N, 'if (told || waits) return;', 'if (waits || !told === null) return;'],
  ['notice: twelve minutes', N, '= 10 * 60_000', '= 12 * 60_000'],
  ['notice: eight minutes', N, '= 10 * 60_000', '= 8 * 60_000'],
  ['notice: any day', N, 'a.day === first && a.before', 'a.day >= first && a.before'],
  ['notice: the later of two', N, 'const changed = days.find(', 'const changed = [...days].reverse().find('],
  ['notice: UTC in place of the zone', N, 'clientWeek(new Date(), zone);', "clientWeek(new Date(), zone && 'UTC');"],
  ['notice: the error in full in the log', N, 'err instanceof Error ? err.name', 'err instanceof Error ? err.message'],
  ['notice: finished ones count as open', 'src/workout/planned-day.ts', 'completed_at: null, ', ''],
  ['notice: left out ones count as open', 'src/workout/planned-day.ts', ', skipped_at: null', ''],
  ['notice: today as a plain date missed', 'src/workout/planned-day.ts', ', { scheduled_for: new Date(today) }', ''],
  ['text: with the numbers', W + 'plan-day-edits.ts', '    ...WAS_FIELDS.map((f) => compared(r, f)),\n    r.superset', '    r.order,\n    ...WAS_FIELDS.map((f) => compared(r, f)),\n    r.superset'],
  ['text: without the note', W + 'plan-day-edits.ts', "JSON.stringify([read, note?.trim() || null])", 'JSON.stringify([read, note === undefined])'],
  ['still owed: not this client', N, 'client_id: clientId, completed_at', 'completed_at'],
  ['still owed: finished', N, 'client_id: clientId, completed_at: null, ', 'client_id: clientId, '],
  ['still owed: left out', N, ', skipped_at: null },\n      client', ' },\n      client'],
  ['still owed: not a live student', N, '      client: ELIGIBLE_CLIENT,\n', ''],
  ['still owed: a day that is over', N, 'dayOf) < today) return false;', "dayOf) < today.slice(9, 9)) return false;"],
  ["still owed: today's counts as over", N, 'dayOf) < today)', 'dayOf) <= today)'],
  ['still owed: put back', N, 'if (dayText(rows, workout.client_note) === was) return false;', 'void [dayText, rows, was];'],
  ['still owed: locked out', N, 'return !(isDunningV2Enabled() && (await isDunningLockedOut(prisma, clientId)));', 'return isDunningV2Enabled() || !!isDunningLockedOut;'],
  ['still owed: the lockout without its switch', N, 'return !(isDunningV2Enabled() && (await', 'return !((isDunningV2Enabled() || true) && (await'],
  ['held push: never asked', P + 'held-push-source.ts', '      source.workoutUpdated &&\n', '      source.workoutUpdated && !now &&\n'],
  ['held push: not read back', P + 'held-push-source.ts', 'updatedId && was && DAY_TEXT.test(was)', '!updatedId && was && updatedId && DAY_TEXT.test(was)'],
  ['held push: read back loosely', P + 'held-push-source.ts', 'updatedId && was && DAY_TEXT.test(was)', 'updatedId && was && !!DAY_TEXT'],
  ['name: only one (copy)', W + 'program-name.ts', '(?: \\(copy\\))+$', '(?: \\(copy\\))$'],
  ['name: an empty one', W + 'program-name.ts', 'return own.trim() ? own : name;', 'return own;'],
];
it('each undone line turns a case red', () => {
  const left: string[] = [];
  for (const [what, file, from, to, suites = TELL] of UNDO) {
    const text = readFileSync(file, 'utf8');
    const parts = text.split(from);
    if (parts.length !== 2) {
      writeSync(1, `● UNDO ${what}: NOT APPLIED (${parts.length - 1} places)\n`);
      left.push(what);
      continue;
    }
    writeFileSync(file, parts.join(to));
    try {
      execSync(`npx jest --ci --runInBand --json --outputFile=/tmp/undo.json ${suites}`, { stdio: 'pipe' });
    } catch {
      /* red */
    }
    writeFileSync(file, text);
    const out = JSON.parse(readFileSync('/tmp/undo.json', 'utf8'));
    const red = out.testResults.flatMap((s: any) => s.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.fullName.slice(0, 90)));
    const broken = out.testResults.filter((s: any) => s.status === 'failed' && !s.assertionResults.length).map((s: any) => s.message.slice(0, 300).replace(/\s+/g, ' '));
    if (!red.length || broken.length) left.push(what);
    writeSync(1, `● UNDO ${what}: ${red.length} red of ${out.numTotalTests}${broken.length ? ' DID NOT COMPILE ' + broken[0] : ''} | ${red.slice(0, 3).join(' | ')}\n`);
  }
  expect(left).toEqual([]);
}, 1_300_000);
