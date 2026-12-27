/** Each line of the migration undone once on Postgres; the named case must turn red. Never on the job's branch. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
jest.setTimeout(1500000);
const SQL = 'prisma/migrations/20270502015000_roman_quiet/migration.sql';
const Q = 'test/rls/roman-quiet-rls.spec.ts';
const KINDS = ['roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply'];
const src = readFileSync(SQL, 'utf8');
/** Replaces inside the one statement that begins with `head`. */
const inside = (head: string, from: string | RegExp, to: string): string => {
  const at = src.indexOf(head);
  if (at < 0 || src.indexOf(head, at + 1) >= 0) return src;
  const end = src.indexOf(';\n', at) + 2;
  return src.slice(0, at) + src.slice(at, end).replace(from, () => to) + src.slice(end);
};
const without = (head: string): string => {
  const at = src.indexOf(head);
  return at < 0 || src.indexOf(head, at + 1) >= 0 ? src : src.slice(0, at) + src.slice(src.indexOf(';\n', at) + 2);
};
const leave = (kind: string) => new RegExp(`'${kind}'`);
const BREAKS: Array<[string, string, RegExp]> = [
  ...KINDS.flatMap((k): Array<[string, string, RegExp]> => [
    // The table rule itself would stop such a migration; so the rule is not checked over the old rows here.
    [`3 alerts: ${k} left out`, inside('DELETE FROM "CoachAlert"', leave(k), "'x'").replace('ALTER TABLE "CoachAlert" VALIDATE CONSTRAINT "CoachAlert_alert_type_check";\n', ''), new RegExp(`3: no alert, .* of ${k} `)],
    [`3 inbox: ${k} left out`, inside('DELETE FROM "Notification"', leave(k), "'x'"), new RegExp(`3: no alert, .* of ${k} `)],
    [`3 pushes: ${k} left out`, inside('DELETE FROM "PushOutbox"', leave(k), "'x'"), new RegExp(`3: no alert, .* of ${k} `)],
    [`4 the rule: ${k} left out`, inside('ALTER TABLE "CoachAlert"\n  ADD CONSTRAINT', leave(k), "'x'"), /4: the table refuses/],
  ]),
  ['3 alerts: one kind left out, the rule checks the old rows', inside('DELETE FROM "CoachAlert"', leave(KINDS[0]), "'x'"), /3: /],
  ['3 pushes: a sent one too', inside('DELETE FROM "PushOutbox"', `"status" IN ('pending', 'sending')\n  AND `, ''), /3: no alert, /],
  ['3 pushes: one on the way out left', inside('DELETE FROM "PushOutbox"', `'pending', 'sending'`, `'pending'`), /3: no alert, /],
  ['3 the audit rows left', without('DELETE FROM "AuditLog"'), /3: the owner's lists/],
  ['3 every audit row deleted', inside('DELETE FROM "AuditLog"', ` WHERE "action" = 'roman.safety_route'`, ''), /3: the owner's lists/],
  ['3a the line left after a space', inside('UPDATE "RomanMessage"\nSET "content" = regexp_replace', '( |\\n\\n)', '(\\n\\n)'), /3a: Roman, at the end, after a space/],
  ['3a left after a blank line', inside('UPDATE "RomanMessage"\nSET "content" = regexp_replace', '( |\\n\\n)', '( )'), /3a: Roman, at the end, after a blank line/],
  ['3a left in the middle', without('UPDATE "RomanMessage"\nSET "content" = replace('), /3a: Roman, in the middle/],
  ['3a the cut at the end over a client too', inside('UPDATE "RomanMessage"\nSET "content" = regexp_replace', `"role" = 'roman'`, 'true'), /3a: Roman, at the end/],
  ['3a the cut in the middle over a client too', inside('UPDATE "RomanMessage"\nSET "content" = replace(', `"role" = 'roman'`, 'true'), /3a: Roman, in the middle/],
  ['4 the rule taken out', without('ALTER TABLE "CoachAlert"\n  ADD CONSTRAINT').replace('ALTER TABLE "CoachAlert" VALIDATE CONSTRAINT "CoachAlert_alert_type_check";\n', ''), /4: the table refuses/],
  ['4 the trigger taken out', without('CREATE TRIGGER "AuditLog_skip_roman_safety_route"'), /4: the table refuses/],
];
const reds = (): string[] => {
  const env = { ...process.env };
  delete env.JEST_WORKER_ID;
  const run = spawnSync(process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'jest.rls.config.js', Q, '--runInBand', '--ci', '--silent', '--testTimeout=60000'], { encoding: 'utf8', env, timeout: 200000, maxBuffer: 1 << 28 });
  const text = `${run.stdout}${run.stderr}`;
  if (/Test suite failed to run/.test(text) || !/^Tests: .*(passed|failed)/m.test(text)) return [`NO RESULT ${text.slice(-500)}`];
  return [...new Set([...text.matchAll(/^\s+● (.+)$/gm)].map((m) => m[1]).filter((n) => n !== 'Console'))];
};
it('every break is caught', async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl() } } });
  const clean = async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM "CoachAlert"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "Notification"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "PushOutbox"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "AuditLog"`);
  };
  const out: string[] = [];
  const free: string[] = [];
  const began = Date.now();
  const plain = async (when: string) => {
    await clean();
    const red = reds();
    (red.length ? free : out).push(`unbroken ${when}: ${red.join(' | ') || 'green'}`);
  };
  await plain('before');
  for (const [name, sql, wanted] of BREAKS) {
    if (Date.now() - began > 23 * 60000) { free.push(`${name}: NOT RUN, no time left`); continue; }
    if (sql === src) { free.push(`${name}: the break was not made`); continue; }
    await clean();
    writeFileSync(SQL, sql);
    let red: string[] = [];
    try { red = reds(); } finally { writeFileSync(SQL, src); }
    const hit = red.some((r) => wanted.test(r)) && !red[0].startsWith('NO RESULT');
    (hit ? out : free).push(`${name} -> ${red.length} red: ${red.slice(0, 3).join(' || ') || 'NOTHING'}`);
  }
  await plain('after');
  await prisma.$disconnect();
  throw new Error(`BREAKS\n${out.map((l) => `  ● ${l}`).join('\n')}\nFREE ${free.length}\n${free.map((l) => `  ● FREE ${l}`).join('\n')}`);
});
