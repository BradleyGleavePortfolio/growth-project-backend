/**
 * ROMAN-QUIET-BE (owner #DYN-E75, 2026-12-26) on real Postgres, points 3, 3a and 4 of the order: what a coach and the
 * owner were told of Roman's safety replies is deleted, the line that said so is cut out of his stored replies, and the
 * table refuses such an alert from then on. The suite runs down.sql (the state before), writes one of everything, then
 * runs migration.sql and reads every list, count, card and inbox through the real services. K coaches the client A,
 * O is the owner. The samples are neutral or Roman's own fixed words. Runs in rls-live-tests on a copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import type { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { AuditAction, AuditService } from '../../src/audit/audit.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { InboxBlockRule } from '../../src/notifications/inbox-block-rule';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { COACH_CLIENT_LINK } from '../../src/notifications/push/lock-screen-copy';
import type { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('roman-quiet-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DIR = join(__dirname, '../../prisma/migrations/20270502015000_roman_quiet');
const statements = (file: string): string[] =>
  readFileSync(join(DIR, file), 'utf8')
    .replace(/^--.*$/gm, '')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));

const GONE = ['roman_crisis_reply', 'roman_urgent_reply', 'roman_eating_disorder_reply'];
const KEPT = ['community_photo_safety', 'community_text_safety', 'risk_red_transition'];
/** Every state of a push. The first two are still in the queue. */
const PUSHES = ['pending', 'sending', 'sent', 'dropped'];
const ROUTE = 'roman.safety_route';
const LINE = "We've let your coach know so they can check in with you.";
const AFTER = 'A physician, or a qualified professional who works with eating concerns,';
/** [where the line stands, the stored reply, what is left of it]. */
const REPLIES: Array<[string, string, string]> = [
  ['at the end, after a space', `Fixed words. ${LINE}`, 'Fixed words.'],
  [
    'at the end, after a blank line',
    `A reply.\n\nMore of it.\n\n${LINE}`,
    'A reply.\n\nMore of it.',
  ],
  [
    'in the middle of the fixed text',
    `Messages reaches them. ${LINE} ${AFTER} is the right person.`,
    `Messages reaches them. ${AFTER} is the right person.`,
  ],
  [
    'a reply without it',
    'We can check in on your plan  tomorrow. ',
    'We can check in on your plan  tomorrow. ',
  ],
];

(DB_URL ? describe : describe.skip)('ROMAN-QUIET-BE on Postgres', () => {
  jest.setTimeout(60_000);
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  // The runner gives each client one connection, so what waits for a lock needs a client of its own.
  const [old, later] = [1, 2].map(() => new PrismaClient({ datasources: { db: { url: DB_URL } } }));
  const db = stub<PrismaService>(prisma);
  const [K, A, O] = [randomUUID(), randomUUID(), randomUUID()];
  const chat = randomUUID();
  const alertId: Record<string, string> = {};
  const alerts = new CoachAlertsService(db);
  const inbox = new NotificationsService(
    db,
    undefined,
    undefined,
    undefined,
    new InboxBlockRule(db),
  );
  const center = new CommandCenterService(
    db,
    stub<AdminPtmService>({}),
    alerts,
    new SubCoachScopeService(db),
  );
  const audit = new AuditService(db);

  const run = (file: string) =>
    prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        for (const s of statements(file)) await tx.$executeRawUnsafe(s);
      },
      { timeout: 30_000 },
    );
  const alert = (kind: string, tx: Prisma.TransactionClient = prisma) =>
    tx.coachAlert.create({
      data: { coach_id: K, client_id: A, alert_type: kind, severity: 'critical', message: 'Alert' },
    });
  /** The alert, its inbox row and its push, as the server wrote the three of them. */
  const tell = async (kind: string): Promise<void> => {
    alertId[kind] = (await alert(kind)).id;
    const kept = { user_id: K, kind: 'coach_alert', body: 'Alert' };
    const payload = { alertId: alertId[kind], alertType: kind, severity: 'critical' };
    await prisma.notification.create({
      data: { ...kept, payload, deep_link: `${COACH_CLIENT_LINK}${A}` },
    });
    const context = { alertId: alertId[kind], ...(kind === KEPT[2] ? {} : { safetyAlert: kind }) };
    for (const status of PUSHES) {
      await prisma.pushOutbox.create({
        data: { ...kept, status, title: 'TGP', collapse_key: alertId[kind], data: {}, context },
      });
    }
  };
  const note = (action: string) =>
    audit.write({ action, actorId: A, targetType: 'RomanSession', targetId: chat });
  const stored = async (role: 'roman' | 'user') =>
    (
      await prisma.romanMessage.findMany({ where: { user_id: A, role }, orderBy: { id: 'asc' } })
    ).map((m) => m.content);
  const code = async (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => 'written',
      (e: Error) => /23514/.exec(e.message)?.[0] ?? e.message,
    );

  beforeAll(async () => {
    await run('down.sql');
    for (const [id, role, coach_id] of [
      [K, 'coach', null],
      [O, 'owner', null],
      [A, 'student', K],
    ] as const) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `quiet-${id}`, name: 'Live person', role, coach_id },
      });
    }
    await prisma.romanSession.create({
      data: { id: chat, user_id: A, surface: 'client', day_key: '2026-12-26' },
    });
    for (const kind of [...GONE, ...KEPT]) await tell(kind);
    for (const action of [ROUTE, ROUTE, 'user.role_changed']) await note(action);
    for (const [i, [, before]] of REPLIES.entries()) {
      for (const role of ['roman', 'user'] as const) {
        await prisma.romanMessage.create({
          data: { id: `${role}-${i}-${chat}`, session_id: chat, user_id: A, role, content: before },
        });
      }
    }
    expect(await alerts.listForCoach({ coachId: K })).toHaveLength(6); // the state before is really there
    expect(await audit.list({ action: ROUTE })).toHaveLength(2);
    await run('migration.sql');
  });
  afterAll(() => Promise.all([prisma, old, later].map((client) => client.$disconnect())));

  it.each(GONE)('3: no alert, inbox row or queued push of %s is left', async (kind) => {
    expect([
      await prisma.coachAlert.count({ where: { alert_type: kind } }),
      await prisma.notification.count({
        where: { payload: { path: ['alertType'], equals: kind } },
      }),
    ]).toEqual([0, 0]);
    const pushes = await prisma.pushOutbox.findMany({
      where: { user_id: K, context: { path: ['safetyAlert'], equals: kind } },
    });
    // Only queued pushes are named for deletion: one that is over is left to the server's own 30 days.
    expect(pushes.map((p) => p.status).sort()).toEqual(['dropped', 'sent']);
  });

  it("3: the coach's lists, counts, cards and inbox hold the other alerts and no more", async () => {
    const kept = [...KEPT].sort();
    const queue = await center.getActionQueue(K, {});
    expect(queue.items.map((i) => i.alert_type as string).sort()).toEqual(
      [...KEPT.slice(0, 2), 'high_churn_risk'].sort(),
    );
    expect(queue.total_pending).toBe(3);
    expect((await alerts.listForCoach({ coachId: K })).map((a) => a.alert_type).sort()).toEqual(
      kept,
    );
    const { items } = await inbox.listNotifications(K, {});
    expect(items.map((n) => (n.payload as { alertType: string }).alertType).sort()).toEqual(kept);
    expect(await inbox.getUnreadCount(K)).toBe(3);
    for (const kind of GONE) {
      await expect(center.getSafetyAlert(alertId[kind], K)).rejects.toThrow(NotFoundException);
    }
    const queued = { user_id: K, status: { in: PUSHES.slice(0, 2) } };
    expect(await prisma.pushOutbox.count({ where: queued })).toBe(2 * KEPT.length);
  });

  it("3: the owner's lists hold none of them, and every other audit row stays", async () => {
    expect((await alerts.listAllForOwner({ coachId: K })).map((a) => a.alert_type)).toEqual([
      'risk_red_transition',
    ]);
    expect(await audit.list({ action: ROUTE })).toEqual([]);
    const mine = await prisma.auditLog.findMany({ where: { actor_id: A } });
    expect(mine.map((r) => r.action)).toEqual(['user.role_changed']);
  });

  it.each(REPLIES.map(([where], i) => [where, i] as const))(
    '3a: Roman, %s: only the line goes; the same words of the client stay',
    async (_where, i) => {
      expect((await stored('roman'))[i]).toBe(REPLIES[i][2]);
      expect((await stored('user'))[i]).toBe(REPLIES[i][1]);
    },
  );

  it('4: the table refuses the three kinds and takes every other; the audit log keeps no such row and says no name', async () => {
    for (const kind of GONE) expect([kind, await code(alert(kind))]).toEqual([kind, '23514']);
    for (const kind of KEPT) {
      const { id } = await alert(kind);
      await prisma.coachAlert.delete({ where: { id } });
    }
    const said: string[] = [];
    Reflect.set(audit, 'logger', { error: (line: string) => said.push(line) });
    await note(ROUTE);
    expect(await prisma.auditLog.count({ where: { action: ROUTE } })).toBe(0);
    expect(said.filter((line) => line.includes(A) || line.includes(chat))).toEqual([]);
  });

  it("4: an old server's audit row of a safety reply is refused in one short line that names nobody; every other row is written", async () => {
    const row = { actorId: O, targetType: 'RomanSession', targetId: chat };
    const refused = await prisma.auditLog
      .create({ data: AuditService.buildRow({ action: ROUTE, ...row }) })
      .then(
        () => 'written',
        (e: Error) => e.name,
      );
    expect(refused).toBe('PrismaClientUnknownRequestError'); // not PrismaClientRustPanicError: no row back is a panic
    const said: string[] = [];
    Reflect.set(audit, 'logger', { error: (line: string) => said.push(line) });
    await audit.write({ action: ROUTE, ...row }); // the old server waits for this before it sends its reply
    expect(said).toEqual([expect.stringContaining('a safety reply of Roman is not logged')]);
    expect(said[0].length).toBeLessThan(1000);
    expect([O, chat].filter((id) => said[0].includes(id))).toEqual([]);
    const others = [...new Set<string>(Object.values(AuditAction)), `${ROUTE}.x`, 'roman.safety'];
    for (const action of others) await audit.write({ action, ...row });
    const written = await prisma.auditLog.findMany({ where: { actor_id: O } });
    expect(written.map((r) => r.action).sort()).toEqual([...others].sort());
    expect(said).toHaveLength(1);
  });

  it('4: a server still running the old code: an alert it is writing is deleted, one it writes meanwhile is refused', async () => {
    await run('down.sql');
    let finish = (): void => undefined;
    const held = new Promise<void>((r) => (finish = r));
    let begun = (): void => undefined;
    const started = new Promise<void>((r) => (begun = r));
    const writing = old.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await alert(GONE[0], tx);
        begun();
        await held;
      },
      { timeout: 20_000 },
    );
    await started;
    const ended: string[] = [];
    const migrating = run('migration.sql').then(() => ended.push('migration'));
    await new Promise((r) => setTimeout(r, 500));
    const late = code(alert(GONE[1], later)).finally(() => ended.push('late'));
    await new Promise((r) => setTimeout(r, 1000));
    expect(ended).toEqual([]); // the migration waits for the open write, the late one behind the migration
    finish();
    await Promise.all([writing, migrating]);
    expect(await late).toBe('23514');
    expect(await prisma.coachAlert.count({ where: { alert_type: { in: GONE } } })).toBe(0);
  });

  it('4: down.sql takes both rules away, and says that nothing comes back and what to run before a later release', async () => {
    const before = await stored('roman');
    await run('down.sql');
    for (const kind of GONE) expect(await code(alert(kind))).toBe('written');
    await note(ROUTE);
    expect(await prisma.auditLog.count({ where: { action: ROUTE } })).toBe(1);
    expect(await stored('roman')).toEqual(before);
    expect(readFileSync(join(DIR, 'down.sql'), 'utf8')).toMatch(/cannot (be brought|come) back/);
    expect(readFileSync(join(DIR, 'down.sql'), 'utf8')).toMatch(
      /run the SQL of migration\.sql by hand again/,
    );
    await run('migration.sql'); // and up again over the new rows
    expect(await prisma.coachAlert.count({ where: { alert_type: { in: GONE } } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: ROUTE } })).toBe(0);
  });
});
