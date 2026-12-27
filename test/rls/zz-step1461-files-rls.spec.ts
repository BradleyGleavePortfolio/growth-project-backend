/** STEP-1461, lane only: the files themselves, run as the release runs them (prisma migrate deploy) and by hand (psql). */
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const DIR = 'prisma/migrations/20270502015000_roman_quiet';
const KINDS = ['roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply'];

(DB_URL ? describe : describe.skip)('STEP-1461: the files of 20270502015000', () => {
  jest.setTimeout(180_000);
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const plain = DB_URL ? DB_URL.split('?')[0] : '';
  const [K, A] = [randomUUID(), randomUUID()];
  const sh = (cmd: string, args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: plain, DIRECT_URL: plain };
    delete env.JEST_WORKER_ID;
    const r = spawnSync(cmd, args, { encoding: 'utf8', env, timeout: 120_000 });
    return { code: r.status, said: `${r.stdout}${r.stderr}` };
  };
  const byHand = (file: string) => sh('psql', [plain, '-X', '-v', 'ON_ERROR_STOP=1', '-f', `${DIR}/${file}`]);
  const deploy = () => sh('npx', ['prisma', 'migrate', 'deploy']);
  /** Both rules as the database holds them. */
  const rules = async (): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ d: string }[]>`
        SELECT pg_get_constraintdef(oid) || ' valid=' || convalidated AS d FROM pg_constraint WHERE conname = 'CoachAlert_alert_type_check'
        UNION ALL SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname = 'AuditLog_skip_roman_safety_route'
        UNION ALL SELECT pg_get_functiondef(oid) || ' acl=' || coalesce(proacl::text, '-') FROM pg_proc WHERE proname = 'audit_log_skip_roman_safety_route'`
    ).map((r) => r.d);
  const rows = async () => ({
    alerts: (await prisma.coachAlert.findMany({ orderBy: { alert_type: 'asc' } })).map((a) => a.alert_type),
    audit: (await prisma.auditLog.findMany({ orderBy: { action: 'asc' } })).map((a) => a.action),
  });
  const write = async (alerts: string[], actions: string[]) => {
    for (const alert_type of alerts)
      await prisma.coachAlert.create({ data: { coach_id: K, client_id: A, alert_type, severity: 'critical', message: 'x' } });
    for (const action of actions) await prisma.auditLog.create({ data: { action, actor_id: A } });
  };
  let first: string[] = [];

  beforeAll(async () => {
    for (const [id, role, coach_id] of [[K, 'coach', null], [A, 'student', K]] as const)
      await prisma.user.create({ data: { id, supabase_id: id, email: `step-${id}`, name: 'Live person', role, coach_id } });
    first = await rules();
    await write(['community_text_safety'], ['user.role_changed']);
  });
  afterAll(() => prisma.$disconnect());

  it('forward: the release left both rules, valid, the function not open to the public roles', () => {
    expect(first).toHaveLength(3);
    expect(first[0]).toContain('valid=true');
    expect(first[1]).toContain("WHEN ((new.action = 'roman.safety_route'::text))");
    expect(first[2]).toContain("RAISE EXCEPTION 'a safety reply of Roman is not logged'");
    expect(first[2]).not.toMatch(/acl=.*(anon|authenticated|\{=|,=)/);
  });

  it('twice as a release: nothing is pending and nothing changes', async () => {
    const r = deploy();
    expect([r.code, /No pending migrations/.test(r.said)]).toEqual([0, true]);
    expect(await rules()).toEqual(first);
    expect(await rows()).toEqual({ alerts: ['community_text_safety'], audit: ['user.role_changed'] });
  });

  it('twice by hand, over itself: it stops at its first statement and changes nothing', async () => {
    const r = byHand('migration.sql');
    expect(r.code).not.toBe(0);
    expect(r.said).toMatch(/CoachAlert_alert_type_check.*already exists/);
    expect(await rules()).toEqual(first);
    expect(await rows()).toEqual({ alerts: ['community_text_safety'], audit: ['user.role_changed'] });
  });

  it('back, and back twice: both rules are gone, no row moves', async () => {
    for (const _ of [1, 2]) {
      const r = byHand('down.sql');
      expect([r.code, r.said.includes('ERROR')]).toEqual([0, false]);
      expect(await rules()).toEqual([]);
      expect(await rows()).toEqual({ alerts: ['community_text_safety'], audit: ['user.role_changed'] });
    }
  });

  it('after down.sql a release does not bring the rules back; the SQL by hand does, and takes what was written meanwhile', async () => {
    await write(KINDS, ['roman.safety_route', 'user.role_changed']);
    const r = deploy();
    expect([r.code, /No pending migrations/.test(r.said)]).toEqual([0, true]);
    expect(await rules()).toEqual([]);
    expect((await rows()).alerts).toHaveLength(4);
    const again = byHand('migration.sql');
    expect([again.code, again.said.includes('ERROR')]).toEqual([0, false]);
    expect(await rules()).toEqual(first);
    expect(await rows()).toEqual({ alerts: ['community_text_safety'], audit: ['user.role_changed', 'user.role_changed'] });
  });
});
