/** Review seat LS, growth-project-backend#1461 round 1. A throwaway spec: what a server that still runs the old code meets. */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { AuditService } from '../../src/audit/audit.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CoachAlertEmitter } from '../../src/notifications/emitters/coach-alert.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const DIR = join(__dirname, '../../prisma/migrations/20270502015000_roman_quiet');
const ROUTE = 'roman.safety_route';

(DB_URL ? describe : describe.skip)('LS: the rules of 20270502015000 as an old server meets them', () => {
  jest.setTimeout(60_000);
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const [K, A] = [randomUUID(), randomUUID()];
  const row = { action: ROUTE, actor_id: A, actor_role: 'student', target_type: 'RomanSession', target_id: 'chat' };
  const failure = async (work: Promise<unknown>): Promise<Error> => work.then(() => new Error('written'), (e: Error) => e);

  beforeAll(async () => {
    for (const [id, role, coach_id] of [[K, 'coach', null], [A, 'student', K]] as const) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `ls-${id}`, name: 'Live person', role, coach_id } });
    }
  });
  afterAll(() => prisma.$disconnect());

  it('fact: the check on CoachAlert is refused with the row, client and kind, in the error text of the database', async () => {
    const e = await failure(
      prisma.coachAlert.create({ data: { coach_id: K, client_id: A, alert_type: 'roman_crisis_reply', message: 'x' } }),
    );
    expect(e.message).toMatch(/23514/);
    expect(e.message).toContain(A);
  });

  it('the dropped audit row does not make the database engine of the server panic', async () => {
    const e = await failure(prisma.auditLog.create({ data: row }));
    expect(e.name).not.toBe('PrismaClientRustPanicError');
  });

  it('fact: other queries go on beside it', async () => {
    const all = await Promise.allSettled(
      Array.from({ length: 80 }, (_, i) =>
        i % 4 === 0 ? prisma.auditLog.create({ data: row }).catch(() => 1) : prisma.user.count(),
      ),
    );
    expect(all.filter((r) => r.status === 'rejected')).toEqual([]);
  });

  it('the community alerts are written, with inbox row, on the new table rule', async () => {
    const alerts = new CoachAlertsService(prisma, new CoachAlertEmitter(new NotificationsService(prisma)));
    for (const alertType of ['community_photo_safety', 'community_text_safety'] as const) {
      const made = await alerts.createAlert({ coachId: K, clientId: A, alertType, severity: 'critical', message: 'x' });
      expect(made.alert_type).toBe(alertType);
    }
    const inbox = await prisma.notification.findMany({ where: { user_id: K } });
    expect(inbox).toHaveLength(2);
  });

  it('the mend tried: a neutral message in the same trigger: no panic, no name, no row', async () => {
    await prisma.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION "audit_log_skip_roman_safety_route"() RETURNS trigger LANGUAGE plpgsql
       SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RAISE EXCEPTION 'a safety reply of Roman is not logged'; END $$`,
    );
    const e = await failure(prisma.auditLog.create({ data: row }));
    expect(e.name).toBe('PrismaClientUnknownRequestError');
    expect(e.message).not.toContain(A);
    const said: string[] = [];
    const audit = new AuditService(prisma);
    Reflect.set(audit, 'logger', { error: (line: string) => said.push(line) });
    await audit.write({ action: ROUTE, actorId: A, targetId: 'chat' });
    await audit.write({ action: 'user.role_changed', actorId: A });
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain(A);
    expect((await prisma.auditLog.findMany({ where: { actor_id: A } })).map((r) => r.action)).toEqual(['user.role_changed']);
  });

  it('down.sql then says nothing of the way forward again', () => {
    expect(readFileSync(join(DIR, 'down.sql'), 'utf8')).not.toMatch(/again/);
  });
});
void PrismaClient;
