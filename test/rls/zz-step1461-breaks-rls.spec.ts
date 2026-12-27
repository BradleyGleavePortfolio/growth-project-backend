/** Each line of the migration undone once on Postgres; the named case must turn red. Never on the job's branch. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
jest.setTimeout(1500000);
const SQL = 'prisma/migrations/20270502015000_roman_quiet/migration.sql';
const Q = 'test/rls/roman-quiet-rls.spec.ts';
const src = readFileSync(SQL, 'utf8');
const without = (head: string): string => {
  const at = src.indexOf(head);
  return at < 0 || src.indexOf(head, at + 1) >= 0 ? src : src.slice(0, at) + src.slice(src.indexOf(';\n', at) + 2);
};
const FN = "BEGIN RAISE EXCEPTION 'a safety reply of Roman is not logged'; END";
const CASE = /4: an old server's audit row/;
const BREAKS: Array<[string, string, RegExp]> = [
  ['the row swallowed again', src.replace(FN, 'BEGIN RETURN NULL; END'), CASE],
  ['the row let through', src.replace(FN, 'BEGIN RETURN NEW; END'), CASE],
  ['the message names the client', src.replace(FN, "BEGIN RAISE EXCEPTION 'a safety reply of Roman is not logged %', NEW.actor_id; END"), CASE],
  ['a check in place of the trigger', without('CREATE TRIGGER "AuditLog_skip_roman_safety_route"').replace(`DELETE FROM "AuditLog" WHERE "action" = 'roman.safety_route';`, `DELETE FROM "AuditLog" WHERE "action" = 'roman.safety_route';\nALTER TABLE "AuditLog" ADD CONSTRAINT "zz" CHECK ("action" <> 'roman.safety_route');`), CASE],
  ['every audit row refused', src.replace(`FOR EACH ROW WHEN (NEW."action" = 'roman.safety_route')`, 'FOR EACH ROW'), CASE],
  ['rows with a like name refused', src.replace(`WHEN (NEW."action" = 'roman.safety_route')`, `WHEN (NEW."action" LIKE 'roman.safety%')`), CASE],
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
    await prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" DROP CONSTRAINT IF EXISTS "zz"`);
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
  console.log(`BREAKS\n${out.join('\n')}\nFREE ${free.length}\n${free.join('\n')}`);
  expect(free).toEqual([]);
  expect(out).toHaveLength(BREAKS.length + 2);
});
