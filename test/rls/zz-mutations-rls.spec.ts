// Throwaway, on a ci/dup branch only: undo one line of the change, run the live suite, say which tests turn red.
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';

const U = 'src/messaging/unanswered.ts';
const B = 'src/coach/brief/coach-brief.service.ts';
const C = 'src/messaging/coach-messaging.controller.ts';
const M: Array<[name: string, file: string, from: string, to: string, nth?: number]> = [
  ['00 control, nothing undone', U, '', ''],
  ['01 clients in a block stay in', U, 'await countedClients(prisma, readerId, roster)', '[...roster]'],
  ['02 no early {} without clients', U, 'if (clientIds.length === 0) return {};', ''],
  ['03 answers: any thread of the client', U, 'm."coach_id" = u."coach_id" AND m."client_id" = u."id"', 'm."client_id" = u."id"', 0],
  ['04 answers: any client of the coach', U, 'm."coach_id" = u."coach_id" AND m."client_id" = u."id"', 'm."coach_id" = u."coach_id"', 0],
  ['05 answers: the client answers too', U, 'AND m."sender_id" IS DISTINCT FROM u."id"', ''],
  ['06 answers: = in place of IS DISTINCT (gone account)', U, 'm."sender_id" IS DISTINCT FROM u."id"', 'm."sender_id" <> u."id"'],
  ['07 answers: deleted ones count', U, 'AND m."deleted_at" IS NULL AND m."automated_by" IS NULL', 'AND m."automated_by" IS NULL'],
  ['08 answers: automated ones count', U, 'AND m."deleted_at" IS NULL AND m."automated_by" IS NULL', 'AND m."deleted_at" IS NULL'],
  ['09 answers: broadcasts count', U, 'AND NOT EXISTS (SELECT 1 FROM "coach_broadcast_deliveries" d WHERE d."message_id" = m."id")', ''],
  ['10 answers: author the reader blocked counts', U, '(b."blocker_id" = ${readerId} AND b."blocked_id" = m."sender_id")', '(FALSE AND b."blocker_id" = ${readerId})'],
  ['11 answers: author who blocked the reader counts', U, 'OR (b."blocked_id" = ${readerId} AND b."blocker_id" = m."sender_id")', ''],
  ['12 answers: the first, not the last', U, 'ORDER BY m."created_at" DESC LIMIT 1', 'ORDER BY m."created_at" LIMIT 1'],
  ['13 Done is not read', U, 's."user_id" = u."coach_id" AND s."coach_id"', 'FALSE AND s."coach_id"'],
  ['14 Done: a row of any person', U, 's."user_id" = u."coach_id" AND s."coach_id" = u."coach_id"', 's."coach_id" = u."coach_id"'],
  ['15 Done: a row of any thread', U, 's."user_id" = u."coach_id" AND s."coach_id" = u."coach_id"', 's."user_id" = u."coach_id"'],
  ['16 Done: a row of any client', U, ' AND s."client_id" = u."id"', ''],
  ['17 GREATEST is LEAST', U, 'SELECT GREATEST(', 'SELECT LEAST('],
  ['18 since is the newest', U, 'min(m."created_at")', 'max(m."created_at")'],
  ['19 last_at is the oldest', U, 'max(m."created_at") AS "last_at"', 'min(m."created_at") AS "last_at"'],
  ['20 last_message_id is the oldest', U, 'm."created_at" DESC, m."id" DESC', 'm."created_at", m."id" DESC'],
  ['21 no tie-break by id', U, 'm."created_at" DESC, m."id" DESC', 'm."created_at" DESC'],
  ['22 waits: any thread of the client', U, 'm."coach_id" = u."coach_id" AND m."client_id" = u."id"', 'm."client_id" = u."id"', 1],
  ['23 waits: any client of the coach', U, 'm."coach_id" = u."coach_id" AND m."client_id" = u."id"', 'm."coach_id" = u."coach_id"', 1],
  ['24 waits: the coach side too', U, 'm."sender_id" IS NOT DISTINCT FROM u."id" AND', ''],
  ['25 waits: deleted ones', U, 'IS NOT DISTINCT FROM u."id" AND m."deleted_at" IS NULL', 'IS NOT DISTINCT FROM u."id"'],
  ['26 waits: from the answer on, not after it', U, 'm."created_at" > COALESCE', 'm."created_at" >= COALESCE'],
  ['27 waits: never answered, no COALESCE', U, `COALESCE(a."up_to", '-infinity')`, 'a."up_to"'],
  ['28 waits: no upper bound (speed only)', U, `AND m."created_at" < 'infinity'`, ''],
  ['29 waits: = in place of IS NOT DISTINCT (speed only)', U, 'm."sender_id" IS NOT DISTINCT FROM u."id"', 'm."sender_id" = u."id"'],
  ['30 the start day is back', U, `AND m."created_at" < 'infinity'`, `AND m."created_at" < 'infinity' AND (m."read_at" IS NULL OR m."read_at" >= '2026-12-22T08:00:00')`],
  ['31 only unread waits, as before', U, `AND m."created_at" < 'infinity'`, `AND m."created_at" < 'infinity' AND m."read_at" IS NULL`],
  ['32 clients beyond the asked', U, 'u."id" = ANY(${clientIds}::text[]) AND', 'cardinality(${clientIds}::text[]) > 0 AND'],
  ['33 clients who do not wait are listed', U, ' AND w."count" > 0`', '`'],
  ['34 the inbox row leaves the key out', U, 'unanswered: waiting[row.client_id] ?? null', 'unanswered: waiting[row.client_id]'],
  ['35 Done: any thread', U, 'm."id" = ${messageId} AND m."coach_id" = ${thread.coachId}', 'm."id" = ${messageId}'],
  ['36 Done: any client', U, ' AND m."client_id" = ${thread.clientId}', ''],
  ['37 Done: a message of the coach', U, 'm."sender_id" = m."client_id" AND m."deleted_at" IS NULL', 'm."deleted_at" IS NULL'],
  ['38 Done: a deleted message', U, 'm."sender_id" = m."client_id" AND m."deleted_at" IS NULL', 'm."sender_id" = m."client_id"'],
  ['39 Done moves back', U, 'GREATEST("CoachThreadState"."done_up_to", EXCLUDED."done_up_to")', 'EXCLUDED."done_up_to"'],
  ['40 Done on a row that is there keeps the old time', U, 'GREATEST("CoachThreadState"."done_up_to", EXCLUDED."done_up_to")', '"CoachThreadState"."done_up_to"'],
  ['41 Done: updated_at stays', U, `,\n            "updated_at" = EXCLUDED."updated_at"`, ''],
  ['42 Done: no 404', U, 'if (saved === 0)', 'if (saved < 0)'],
  ['43 Done answers null always', U, 'waiting[thread.clientId] ?? null', 'null'],
  ['44 Done answers for the coach of the thread', U, 'this.prisma, thread.actorId, [thread.clientId]', 'this.prisma, thread.coachId, [thread.clientId]'],
  ['45 brief: any message of the client', B, 'id: { in: waiting.map((w) => w.last_message_id) },', ''],
  ['46 brief: only unread, as before', B, 'id: { in: waiting.map((w) => w.last_message_id) },', 'id: { in: waiting.map((w) => w.last_message_id) }, read_at: null,'],
  ['47 brief: before this change', B, 'id: { in: waiting.map((w) => w.last_message_id) },', 'read_at: null,'],
  ['48 brief: nobody waits', B, 'Object.values(await unansweredByClient(this.prisma, coachId, clientIds))', '[] as Array<{ last_message_id: string }>'],
  ['49 unread-count without the new field', C, 'return { ...unread, unanswered_by_client };', 'return unread;'],
  ['50 the inbox without the new field', C, 'this.unanswered.onInbox(req.user.id, await this.inbox.inboxForCoach(req.user.id, query))', 'this.inbox.inboxForCoach(req.user.id, query)'],
];

const part = Number(/part(\d)/.exec(__filename)?.[1] ?? 0);
it('undo each line once', () => {
  const rows: string[] = [];
  M.forEach(([name, file, from, to, nth], i) => {
    if (i > 0 && part > 0 && i % 2 !== part - 1) return;
    const kept = readFileSync(file, 'utf8');
    const parts = from ? kept.split(from) : [kept];
    if (from && parts.length !== (nth === undefined ? 2 : 3)) throw new Error(`${name}: ${parts.length - 1} places`);
    const at = (nth ?? 0) + 1;
    const next = from ? parts.slice(0, at).join(from) + to + parts.slice(at).join(from) : kept;
    const out = `/tmp/mut-${part}.json`;
    if (existsSync(out)) rmSync(out);
    try {
      writeFileSync(file, next);
      spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', 'test/rls/unanswered-rls.spec.ts', '--runInBand', '--testTimeout=15000', '--json', `--outputFile=${out}`], { stdio: 'ignore', timeout: 120_000 });
    } finally {
      writeFileSync(file, kept);
    }
    const r = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
    const red = (r?.testResults?.[0]?.assertionResults ?? []).filter((t: { status: string }) => t.status === 'failed');
    rows.push(`MUT ${r ? (r.numFailedTests ? 'RED ' : 'GREEN') : 'CRASH'} ${name} | ${r?.numPassedTests}/${r?.numFailedTests} broken ${r?.numRuntimeErrorTestSuites} | ${red.slice(0, 3).map((t: { title: string }) => t.title).join(' ; ')}`);
    // eslint-disable-next-line no-console
    console.log(rows[rows.length - 1]);
  });
  writeFileSync(`/tmp/rls-suites/mutations-${part}.txt`, `${rows.join('\n')}\n`);
}, 1_500_000);
