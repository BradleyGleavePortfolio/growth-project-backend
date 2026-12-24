import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

/** LS seat: main's own code first (the red proof), then one broken line at a time; the author's live suite after each. */
const RULE = 'src/messaging/unanswered.ts';
const WIRE = 'src/messaging/coach-messaging.controller.ts';
const BRIEF = 'src/coach/brief/coach-brief.service.ts';
type Break = [name: string, file: string, from: string, to: string];
const BREAKS: Break[] = [
  ['Done takes the time of the tap, not of the message', RULE, `m."client_id", m."created_at", now() AT TIME ZONE 'UTC'`, `m."client_id", now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'`],
  ['Done is kept on the row of whoever taps', RULE, `SELECT gen_random_uuid()::text, m."coach_id", m."coach_id"`, `SELECT gen_random_uuid()::text, \${thread.actorId}, m."coach_id"`],
  ['a message at the very time of Done still waits', RULE, `AND m."created_at" > COALESCE`, `AND m."created_at" >= COALESCE`],
  ["a package's message answers, the welcome does not", RULE, `m."automated_by" IS NULL`, `m."automated_by" IS DISTINCT FROM 'coach_welcome'`],
  ['who ever got a broadcast is never answered', RULE, `WHERE d."message_id" = m."id")`, `WHERE d."recipient_id" = u."id")`],
  ["the block of the thread's coach in place of the reader's", RULE, `(b."blocker_id" = \${readerId} AND`, `(b."blocker_id" = u."coach_id" AND`],
  ['Done counts only where nobody ever answered', RULE, 'SELECT GREATEST(', 'SELECT COALESCE('],
  ['only the head coach can answer', RULE, `m."sender_id" IS DISTINCT FROM u."id"`, `m."sender_id" = u."coach_id"`],
  ['an edit counts as a new answer', RULE, `(SELECT m."created_at" FROM "CoachMessage" m`, `(SELECT COALESCE(m."edited_at", m."created_at") FROM "CoachMessage" m`],
  ["Done lifts the coach's mute", RULE, `"updated_at" = EXCLUDED."updated_at"\``, `"updated_at" = EXCLUDED."updated_at", "muted_until" = NULL\``],
  ['Done reaches one millisecond further', RULE, `m."client_id", m."created_at", now()`, `m."client_id", m."created_at" + interval '1 millisecond', now()`],
  ['the inbox leaves the key out in place of null', RULE, 'waiting[row.client_id] ?? null', 'waiting[row.client_id] as Unanswered'],
  ['the brief counts only what is still unread', BRIEF, 'id: { in: waiting.map((w) => w.last_message_id) },', 'id: { in: waiting.map((w) => w.last_message_id) }, read_at: null,'],
  ['the brief quotes outside its own threads', BRIEF, '          ...ownThreads(coachId, briefMode),\n          // COUNT-DELETED-BE', '          // COUNT-DELETED-BE'],
  ['the route asks for the head coach', WIRE, 'this.unanswered.byClient(req.user.id)', "this.unanswered.byClient(String(req.user.id) === '' ? '' : req.user.id).then((all) => Object.fromEntries(Object.entries(all).slice(0, 5)))"],
];

const run = () => {
  const out = '/tmp/ls-mutation.json';
  writeFileSync(out, '{}');
  const r = spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', 'test/rls/unanswered-rls.spec.ts', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const json = JSON.parse(readFileSync(out, 'utf8'));
  const failed: string[] = (json.testResults ?? []).flatMap((t: { assertionResults: Array<{ status: string; fullName: string }> }) =>
    t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName.replace('NEEDS-ANSWER-BE: read and not answered ', '')));
  return { passed: json.numPassedTests, failed, note: json.numTotalTests ? '' : `${r.stdout}${r.stderr}`.slice(-1500) };
};

describe('LS mutations', () => {
  it('red proof and breaks', () => {
    const files = [RULE, WIRE, BRIEF];
    const kept = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
    const back = () => kept.forEach((text, f) => writeFileSync(f, text));
    const lines: string[] = [];
    try {
      const whole = run();
      lines.push(`WHOLE passed ${whole.passed} failed ${whole.failed.length} ${whole.note}`);
      writeFileSync(WIRE, readFileSync('test/rls/ls-main/controller.txt', 'utf8'));
      writeFileSync(BRIEF, readFileSync('test/rls/ls-main/brief.txt', 'utf8'));
      const red = run();
      lines.push(`RED (main's controller and brief) passed ${red.passed} failed ${red.failed.length} ${red.note}`);
      back();
      for (const [name, file, from, to] of BREAKS) {
        const text = kept.get(file) ?? '';
        if (text.split(from).length !== 2) {
          lines.push(`NOT APPLIED ${name}: found ${text.split(from).length - 1} times`);
          continue;
        }
        writeFileSync(file, text.split(from).join(to));
        const r = run();
        lines.push(`${r.failed.length || r.note ? 'RED ' : 'GREEN'} ${name} | failed ${r.failed.length} | ${r.failed.slice(0, 3).join(' ; ')} ${r.note}`);
        back();
      }
    } finally {
      back();
      console.log(`MUTATIONS\n${lines.join('\n')}`);
    }
  }, 1_500_000);
});
