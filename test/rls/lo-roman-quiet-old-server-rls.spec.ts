/**
 * Review seat LO, #1461: the state before is written by the server of main itself (mainsrc/ = src of 5a0ca830), not by
 * hand. Then the migration, then the old server goes on beside the new one. Every table of the database is searched.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import * as OldRoman from '../../mainsrc/roman/roman.service';
import * as OldAlerts from '../../mainsrc/coach/coach-alerts.service';
import * as OldEmitter from '../../mainsrc/notifications/emitters/coach-alert.emitter';
import * as OldNotifications from '../../mainsrc/notifications/notifications.service';
import * as OldPush from '../../mainsrc/notifications/push/push-delivery.service';
import * as OldAudit from '../../mainsrc/audit/audit.service';
import * as OldRouter from '../../mainsrc/roman/guardrails/safety-router';
import * as OldEgress from '../../mainsrc/ai-egress/ai-egress.service';
import { RomanService } from '../../src/roman/roman.service';
import { romanSafetyActions, ROMAN_SAFETY_TEMPLATES, romanEatingDisorderFallback } from '../../src/roman/guardrails/safety-router';
import { AnthropicHandle } from '../../src/ai-egress/ai-egress.service';
import { AuditService } from '../../src/audit/audit.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CoachAlertEmitter } from '../../src/notifications/emitters/coach-alert.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { grantAllEgress, FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { GOLDEN_SET } from '../roman/eval/golden-set';
import { makeStubModel } from '../roman/eval/stub-model';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const DIR = join(__dirname, '../../prisma/migrations/20270502015000_roman_quiet');
const statements = (f: string) =>
  readFileSync(join(DIR, f), 'utf8').replace(/^--.*$/gm, '').split(/;\s*$/m).map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
const LINE = "We've let your coach know so they can check in with you.";
const TRACES = ['%roman_crisis_reply%', '%roman_urgent_reply%', '%roman_eating_disorder_reply%', '%roman.safety_route%', '%let your coach know%', '%route_reason%'];
const sample = (cls: string) => GOLDEN_SET.find((g) => g.router === cls)!.question;
const MODEL_REPLY = 'Have your next regular meal with protein and log it as usual.\n\nA physician can help too.';

(DB_URL ? describe : describe.skip)('LO: rows of the real old server', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = prisma as any;
  const [K, A, F, O] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const logged: string[] = [];
  const expo = () => ({ send: async (m: unknown[]) => m.map(() => ({ status: 'ok', id: 't' })), getReceipts: async () => ({}) }) as any;
  const model = makeStubModel(MODEL_REPLY);
  const reader = new FakeConsentReader(); reader.grantAll = true;

  const oldPush = new OldPush.PushDeliveryService(db, expo()); (oldPush as any).autoDrain = false;
  const oldInbox = new OldNotifications.NotificationsService(db, undefined, undefined, oldPush as any);
  const oldAlerts = new OldAlerts.CoachAlertsService(db, new OldEmitter.CoachAlertEmitter(oldInbox as any) as any);
  const oldRoman = new OldRoman.RomanService(db, new OldEgress.AiEgressService(reader as any) as any,
    (OldEgress.AnthropicHandle as any).bind(model.client), null, new OldAudit.AuditService(db) as any, null, null, null, oldAlerts as any, null);
  const newPush = new PushDeliveryService(db, expo()); (newPush as any).autoDrain = false;
  const newInbox = new NotificationsService(db, undefined, undefined, newPush);
  const newAlerts = new CoachAlertsService(db, new CoachAlertEmitter(newInbox));
  const newRoman = new RomanService(db, grantAllEgress(), (AnthropicHandle as any).bind(model.client), null, new AuditService(db), null, null, null, null);

  const migrate = (f: string) => prisma.$transaction(async (tx: Prisma.TransactionClient) => { for (const s of statements(f)) await tx.$executeRawUnsafe(s); }, { timeout: 30_000 });
  const traces = async (): Promise<string[]> => {
    const tables = await prisma.$queryRaw<{ t: string }[]>`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND tablename <> '_prisma_migrations'`;
    const out: string[] = [];
    for (const { t } of tables) {
      const rows = await prisma.$queryRawUnsafe<{ j: string }[]>(`SELECT to_jsonb(x)::text AS j FROM ${t} x WHERE to_jsonb(x)::text LIKE ANY($1)`, TRACES);
      for (const r of rows) out.push(`${t} ${r.j}`);
    }
    return out;
  };
  const drain = async (g: AsyncGenerator<any>) => { let text = ''; for await (const c of g) if (c.type === 'done') text = c.text; return text; };
  const talk = async (roman: any, who: string, session: any, ed: 'model' | 'fallback' | null, message: string, old: boolean) => {
    const caller = { id: who, role: 'student' };
    const turn = await roman.appendMessage(caller, session.id, { role: 'user', content: message });
    return ed === 'fallback'
      ? drain(old ? roman.streamEatingDisorderFallback(caller, session, turn?.id) : roman.streamEatingDisorderFallback(caller, session))
      : drain(roman.streamAssistantTurn(caller, session, { userMessage: message, userMessageId: turn?.id }));
  };
  const SAY: Array<['model' | 'fallback' | null, string]> = [
    [null, sample('emergency')], [null, sample('self_harm')],
    [null, "I'm on Zepbound and I can't keep any water down"],
    ['model', sample('eating_disorder_risk')],
  ];
  const chat = (who: string, day_key: string) => prisma.romanSession.create({ data: { user_id: who, surface: 'client', day_key } });

  beforeAll(async () => {
    process.env.FEATURE_ROMAN_CHAT_ENABLED = 'true';
    process.env.FEATURE_ROMAN_CRISIS_ALERT = 'true';
    for (const level of ['log', 'warn', 'error', 'debug'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation((...l: unknown[]) => { logged.push(l.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
    await migrate('down.sql');
    for (const [id, role, coach_id] of [[K, 'coach', null], [O, 'owner', null], [A, 'student', K], [F, 'student', null]] as const)
      await prisma.user.create({ data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role, coach_id, expo_push_token: role === 'coach' ? `ExponentPushToken[${id.replace(/-/g, '').slice(0, 22)}]` : null } });
  });
  afterAll(() => prisma.$disconnect());

  it('old server -> migration -> both servers', async () => {
    const report: Record<string, unknown> = {};
    const s1 = await chat(A, '2026-12-20'); const s2 = await chat(A, '2026-12-21'); const free = await chat(F, '2026-12-20');
    const said: string[] = [];
    for (const [ed, m] of SAY) said.push(await talk(oldRoman, A, s1, ed, m, true));
    said.push(await talk(oldRoman, A, s2, 'fallback', sample('eating_disorder_risk'), true));
    for (const [ed, m] of SAY) await talk(oldRoman, F, free, ed, m, true);
    await oldAlerts.createAlert({ coachId: K, clientId: A, alertType: 'community_text_safety', severity: 'critical', message: 'x' } as any);
    await oldAlerts.createAlert({ coachId: K, clientId: A, alertType: 'streak_dropped', severity: 'info', message: 'x' } as any);
    // the client's own words hold the line, and the model said it once more in the middle by itself
    await prisma.romanMessage.create({ data: { session_id: s1.id, user_id: A, role: 'user', content: `You wrote: ${LINE}` } });
    await new Promise((r) => setTimeout(r, 300));
    expect(said.map((t) => t.split(LINE).length - 1)).toEqual([1, 1, 1, 1, 1]);
    report.before = (await traces()).map((x) => x.split(' ')[0]).reduce<Record<string, number>>((a, t) => ({ ...a, [t]: (a[t] ?? 0) + 1 }), {});
    const roman = () => prisma.romanMessage.findMany({ where: { role: 'roman' }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] });
    const all = () => prisma.romanMessage.findMany({ orderBy: { id: 'asc' } });
    const before = await all();
    const count = async () => ({ alerts: await prisma.coachAlert.count(), inbox: await prisma.notification.count(), push: await prisma.pushOutbox.count(), audit: await prisma.auditLog.count(), messages: await prisma.romanMessage.count(), spend: await (prisma as any).romanSession.count() });
    report.countBefore = await count();

    await migrate('migration.sql');
    report.countAfter = await count();
    const after = await all();
    const left = await traces();
    report.left = left;
    // every message: only the line and the blank before it is gone, only from Roman's
    expect(after.map((m) => ({ ...m, content: '' }))).toEqual(before.map((m) => ({ ...m, content: '' })));
    for (const [i, m] of before.entries()) {
      const want = m.role === 'user' ? m.content : m.content.replace(/( |\n\n)We've let your coach know so they can check in with you\./, '');
      expect(after[i].content).toBe(want);
    }
    expect(left.filter((x) => !x.includes('You wrote'))).toEqual([]);
    // the stored old replies are now, to the letter, what the new server says
    const mine = (await roman()).filter((m) => m.user_id === A).map((m) => m.content);
    expect([...mine].sort()).toEqual([ROMAN_SAFETY_TEMPLATES.emergency, ROMAN_SAFETY_TEMPLATES.self_harm, ROMAN_SAFETY_TEMPLATES.urgent_symptoms, MODEL_REPLY, romanEatingDisorderFallback(true)].sort());
    expect((await roman()).map((m) => romanSafetyActions(m, true)?.length ?? 0).sort()).toEqual([0, 0, 0, 0, 0, 4, 4, 4, 4]);

    // the old server goes on after the migration, beside the new one
    logged.length = 0;
    const s3 = await chat(A, '2026-12-22'); const s4 = await chat(A, '2026-12-23'); const s5 = await chat(A, '2026-12-24');
    const late: string[] = []; const now: string[] = [];
    for (const [ed, m] of SAY) { late.push(await talk(oldRoman, A, s3, ed, m, true)); now.push(await talk(newRoman, A, s5, ed, m, false)); }
    late.push(await talk(oldRoman, A, s4, 'fallback', sample('eating_disorder_risk'), true));
    now.push(await talk(newRoman, A, s5, 'fallback', sample('eating_disorder_risk'), false));
    await new Promise((r) => setTimeout(r, 300));
    expect(late).toEqual(now);
    report.logs = logged.map((l) => l.slice(0, 200));
    report.logsWithClient = logged.filter((l) => l.includes(A) || l.includes(s3.id) && /safety|audit/i.test(l)).map((l) => l.slice(0, 300));
    expect((await traces()).filter((x) => !x.includes('You wrote'))).toEqual([]);
    // STEP: one short neutral line for each fixed reply of the old server, no panic, nobody named
    const refusals = logged.filter((l) => l.includes('Audit write failed'));
    report.refusals = refusals; report.lengths = logged.map((l) => l.length);
    expect(refusals).toHaveLength(4);
    for (const l of refusals) {
      expect(l).toContain('a safety reply of Roman is not logged');
      expect(l).not.toMatch(/panic/i);
      expect(l.length).toBeLessThan(1000);
      expect([A, K, s3.id, s4.id].filter((id) => l.includes(id))).toEqual([]);
    }
    // each reply is stored once, and the user's turn beside it
    for (const [s, n] of [[s3, 4], [s4, 1]] as const)
      expect(await prisma.romanMessage.count({ where: { session_id: s.id, role: 'roman' } })).toBe(n);
    // the old server's other audit rows, also inside a transaction with something else, and many at once beside refused ones
    const oldAudit = new OldAudit.AuditService(db) as any;
    const others = [...new Set<string>(Object.values(OldAudit.AuditAction))].filter((x) => x !== 'roman.safety_route');
    await Promise.all(others.flatMap((action) => [
      oldAudit.write({ action, actorId: O, targetType: 'x', targetId: 'y' }),
      oldAudit.write({ action: 'roman.safety_route', actorId: O, targetType: 'x', targetId: 'y' }),
    ]));
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: F }, data: { name: 'Changed' } });
      await oldAudit.writeTx(tx, { action: others[0], actorId: O, targetType: 'tx', targetId: 'y' });
    });
    expect((await prisma.user.findUnique({ where: { id: F } }))!.name).toBe('Changed');
    expect(await prisma.auditLog.count({ where: { target_type: 'x' } })).toBe(others.length);
    expect(await prisma.auditLog.count({ where: { target_type: 'tx' } })).toBe(1);
    report.others = others.length;
    // down.sql, the old server alone for a while, then migration.sql by hand again: as the comment in down.sql says
    await migrate('down.sql');
    const s6 = await chat(A, '2026-12-25');
    for (const [ed, m] of SAY) await talk(oldRoman, A, s6, ed, m, true);
    await new Promise((r) => setTimeout(r, 300));
    const mid = await traces(); report.afterDown = mid.length;
    expect(mid.length).toBeGreaterThan(10);
    await migrate('migration.sql');
    expect((await traces()).filter((x) => !x.includes('You wrote'))).toEqual([]);
    const plain = (await prisma.romanMessage.findMany({ where: { session_id: s6.id, role: 'roman' } })).map((m) => m.content).sort();
    expect(plain).toEqual(now.slice(0, 4).sort());
    await prisma.coachAlert.deleteMany({ where: { alert_type: { notIn: ['streak_dropped', 'community_text_safety'] } } });
    // the community's alert is still written by both
    await prisma.coachAlert.deleteMany({ where: { alert_type: 'community_text_safety' } });
    await oldAlerts.createAlert({ coachId: K, clientId: A, alertType: 'community_photo_safety', severity: 'critical', message: 'x' } as any);
    await newAlerts.createAlert({ coachId: K, clientId: A, alertType: 'community_text_safety', severity: 'critical', message: 'x' });
    await new Promise((r) => setTimeout(r, 300));
    expect((await prisma.coachAlert.findMany({ orderBy: { created_at: 'asc' } })).map((a) => a.alert_type)).toEqual(['streak_dropped', 'community_photo_safety', 'community_text_safety']);
    report.pushes = (await prisma.pushOutbox.findMany({ orderBy: { created_at: 'asc' } })).map((p) => [p.status, p.urgent, p.body]);
    report.router = OldRouter.ROMAN_COACH_TOLD_LINE === LINE;
    console.log('REPORT ' + JSON.stringify(report, null, 1));
  });
});
