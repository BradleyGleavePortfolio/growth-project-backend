// Review cases of the LO lens for growth-project-backend#1438, on real Postgres with the real AI-help ledger, the real
// roster, the real send gate and the real chat store. The model is a stub. Only on a lane, never merged.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { AiConsentService } from '../../src/ai-consent/ai-consent.service';
import { COACH_AI_CONSENT_COPY_SHA256 } from '../../src/ai-consent/ai-consent.constants';
import { AiEgressService, AnthropicHandle, type AnthropicMessagesClient } from '../../src/ai-egress/ai-egress.service';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { AuditService } from '../../src/audit/audit.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanCoachClientService } from '../../src/roman/context/roman-coach-client.service';
import { RomanService } from '../../src/roman/roman.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
import { makeStubModel } from '../roman/eval/stub-model';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('zz-lo-1438-r4-live: no TEST_DATABASE_URL');
jest.setTimeout(120_000);
const out: string[] = [];
const tell = (what: string, got: unknown) => out.push(`● LIVE4 ${what} => ${JSON.stringify(got)}`);
const HEAD = '# CLIENT IN QUESTION';
const BLANK = 'This answer was about a client whose account is deleted.';

(DB_URL ? describe : describe.skip)('a coach, an assistant and the people who were or are clients', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const ledger = new AiConsentService(prisma);
  const egress = new AiEgressService(ledger);
  const audit = new AuditService(prisma);
  const scope = new SubCoachScopeService(prisma);
  const turns = new RomanCoachClientService(prisma, egress, scope, new ConsentService(prisma, audit, scope), audit);
  const model = makeStubModel('Fine.');
  const roman: RomanService = Reflect.construct(RomanService, [
    prisma,
    egress,
    AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>(model.client)),
    new RomanClientContextService(prisma, new FakeSafetyIntakeSource(), egress),
    ...[null, null, null, null, null],
    turns,
  ]);
  const OLD = { ...process.env };
  const [head, aide, other] = [randomUUID(), randomUUID(), randomUUID()];
  const id: Record<string, string> = {};
  const person = async (name: string, coach_id: string | null, role: 'coach' | 'student' = 'student', own = randomUUID(), more: object = {}) => {
    await prisma.user.create({ data: { id: own, supabase_id: own, email: `${own}@example.org`, name, role, coach_id, ...more } });
    id[name] = own;
    return own;
  };
  const yes = (who: string, version = 'client-ai-v4') => ledger.grant(who, { version });
  const ask = async (coach: string, text: string, reply = 'Fine.', day_key = new Date().toISOString().slice(0, 10)) => {
    const caller = { id: coach, role: 'coach' };
    const session =
      (await prisma.romanSession.findFirst({ where: { user_id: coach, surface: 'coach', day_key } })) ??
      (await prisma.romanSession.create({ data: { user_id: coach, surface: 'coach', day_key } }));
    model.reset();
    model.calls.length = 0;
    model.enqueue(reply);
    await roman.appendMessage(caller, session.id, { role: 'user', content: text });
    let shown = '';
    for await (const c of roman.streamAssistantTurn(caller, session, { userMessage: text })) if (c.type === 'done') shown = c.text ?? '';
    const call = model.calls[0]?.body ?? null;
    const row = await prisma.romanMessage.findFirst({ where: { session_id: session.id, role: 'roman' }, orderBy: { created_at: 'desc' } });
    return { shown, system: call ? String(call.system) : null, sent: call ? JSON.stringify(call.messages) : '', copilot: row?.copilot ?? null, session: session.id };
  };

  beforeAll(async () => {
    Object.assign(process.env, { FEATURE_AI_CONSENT_LEDGER_ENABLED: 'true', FEATURE_ROMAN_CHAT_ENABLED: 'true' });
    await person('Hana Head', null, 'coach', head);
    await person('Asa Aide', head, 'coach', aide);
    await person('Otto Other', null, 'coach', other);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: aide } });
    for (const c of [head, aide, other])
      await ledger.decideCoach(c, 'grant', { version: 'coach-ai-v1', copy_sha256: COACH_AI_CONSENT_COPY_SHA256 });
    await person('Yara Yes', head);
    await person('Nora Never', head);
    await person('Wade Withdrew', head);
    await person('Cleo Coachfree', head);
    await person('Lena Lent', head);
    await person('Enid Ended', head);
    await person('Mona Moved', other);
    await person('Fred Former', null);
    await person('Dora Deleted', head, 'student', randomUUID(), { deleted_at: new Date() });
    await person('Arlo Archived', head, 'student', randomUUID(), { archived_at: new Date() });
    for (const n of ['Yara Yes', 'Wade Withdrew', 'Lena Lent', 'Enid Ended', 'Mona Moved', 'Fred Former', 'Dora Deleted', 'Arlo Archived']) await yes(id[n]);
    await yes(id['Cleo Coachfree'], 'client-ai-v4-coach-free');
    await ledger.withdraw(id['Wade Withdrew']);
    for (const [n, unassigned_at] of [['Lena Lent', null], ['Enid Ended', new Date()], ['Mona Moved', null]] as const)
      await prisma.subCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: aide, client_id: id[n], unassigned_at } });
    for (const [n, lbs] of [['Yara Yes', 151.2], ['Wade Withdrew', 199.9], ['Nora Never', 188.8]] as const)
      await prisma.weightLog.create({ data: { user_id: id[n], date: new Date(new Date().toISOString().slice(0, 10)), weight_lbs: lbs } });
    const raise = (name: string, alert_type: string) =>
      prisma.coachAlert.create({ data: { coach_id: head, client_id: id[name], alert_type, message: 'x' } });
    await raise('Lena Lent', 'community_text_safety');
    await raise('Yara Yes', 'missed_checkin');
    const refused = await raise('Yara Yes', 'roman_crisis_reply').then(() => 'STORED', () => 'refused by the database');
    tell('an alert of a chat with Roman', refused);
    expect(refused).not.toBe('STORED');
  });
  afterAll(async () => {
    process.stdout.write(`\n${out.join('\n')}\n`);
    process.env = OLD;
    await prisma.$disconnect();
  });

  let chat = 0;
  it.each<[string, string, string, 'block' | 'held' | 'nobody']>([
    ['an own client who said yes', 'head', 'Yara Yes', 'block'],
    ['one who was never asked', 'head', 'Nora Never', 'held'],
    ['one who withdrew the yes', 'head', 'Wade Withdrew', 'held'],
    ['one who said yes without the coach', 'head', 'Cleo Coachfree', 'held'],
    ['one who is lent to an assistant', 'head', 'Lena Lent', 'block'],
    ['one who moved to another coach', 'head', 'Mona Moved', 'nobody'],
    ['one who left', 'head', 'Fred Former', 'nobody'],
    ['one who deleted the account', 'head', 'Dora Deleted', 'nobody'],
    ['one who is archived', 'head', 'Arlo Archived', 'block'],
    ['an assistant, a client of the head coach', 'aide', 'Yara Yes', 'nobody'],
    ['an assistant, one who is lent', 'aide', 'Lena Lent', 'block'],
    ['an assistant, one no longer lent', 'aide', 'Enid Ended', 'nobody'],
    ['an assistant, one lent who then moved', 'aide', 'Mona Moved', 'nobody'],
    ['another coach', 'other', 'Yara Yes', 'nobody'],
  ])('%s', async (_what, who, name, want) => {
    const coach = { head, aide, other }[who] ?? '';
    const seen = () => prisma.auditLog.count({ where: { action: 'coach.viewed_client_data', actor_id: coach, target_user_id: id[name] } });
    const was = await seen();
    const said = await ask(coach, `How is ${name} doing?`, 'Fine.', `2026-01-${10 + ++chat}`);
    const got = said.system?.includes(`${name}, a client of this coach.`) ? 'block' : /has not allowed AI help/.test(said.shown) ? 'held' : 'nobody';
    await new Promise((r) => setTimeout(r, 50));
    tell(`${who} asks about ${name}`, { got, copilot: said.copilot, shown: said.shown, alert: /A safety alert is open/.test(said.system ?? '') });
    expect(got).toBe(want);
    expect(said.system?.includes(HEAD)).toBe(want === 'block');
    expect(said.system).not.toMatch(/199\.9|188\.8/);
    if (want !== 'block') expect(said.system).not.toMatch(/151\.2/);
    expect((await seen()) - was).toBe(want === 'block' ? 1 : 0);
    if (want === 'nobody') expect(said.copilot).toBeNull();
    // An open alert is told to the client's own coach, and only one from the community.
    expect(/A safety alert is open/.test(said.system ?? '')).toBe(who === 'head' && name === 'Lena Lent');
  });

  it('right behind an answer about one client, a name that is no client: nothing of that person, and the frame says so', async () => {
    await ask(head, 'How is Lena Lent doing?', 'Fine.', '2026-01-30');
    const said = await ask(head, 'How is Mona Moved doing?', 'Fine.', '2026-01-30');
    tell('a name that is no client, behind Lena', { copilot: said.copilot, lena: said.system?.includes('Lena Lent, a client of this coach.') });
    expect(said.system).not.toContain('Mona');
    expect(said.system).toContain('no client of that name was found');
  });

  it('a yes taken back in the middle of a chat, and given again', async () => {
    await ask(head, 'How is Yara Yes doing?', 'Weight is 151.2 lb.');
    await ledger.withdraw(id['Yara Yes']);
    const off = await ask(head, 'and last week?');
    expect(off.system).not.toContain(HEAD);
    expect(off.sent).not.toContain('151.2');
    await yes(id['Yara Yes']);
    const on = await ask(head, 'How is Yara Yes doing?');
    tell('back on', on.system?.slice(on.system.indexOf(HEAD), on.system.indexOf(HEAD) + 700));
    expect(on.system).toContain('151.2 lb');
  });

  it('words of danger: a fixed answer, nobody told, no row but the chat', async () => {
    const all = async () => [await prisma.coachAlert.count(), await prisma.auditLog.count(), await prisma.aiRequestAudit.count()];
    const was = await all();
    for (const text of ['Mona just swallowed 30 ibuprofen', 'I want to kill myself']) {
      const said = await ask(other, text);
      tell('danger', { text, shown: said.shown.slice(0, 80), sent: said.system !== null });
      expect(said.system).toBeNull();
      expect(said.copilot).toBeNull();
      expect(said.shown).toMatch(/911|988/);
      expect(said.shown).not.toMatch(/let your coach know/i);
    }
    expect(await all()).toEqual(was);
  });

  it("the coach's file, then the client's deletion, then the coach's next question", async () => {
    await ask(head, 'How is Yara Yes doing?', 'Weight is 151.2 lb.');
    await ask(head, 'How do I plan a deload?', 'Cut the sets by half.');
    const { session } = await ask(head, 'Compare Yara and Lena');
    const file = async (who: string) => {
      const svc = new DataExportService(prisma);
      const build = fakeOf<(...a: string[]) => Promise<{ buffer: Buffer }>>(Reflect.get(svc, '_buildArchive'));
      return JSON.parse((await build.call(svc, who, randomUUID())).buffer.toString('utf8')).roman_messages as { role: string; content: string | null }[];
    };
    const mine = await file(head);
    const replies = mine.filter((m) => m.role !== 'user');
    tell("the coach's file", { rows: mine.length, replies: replies.length, without: replies.filter((m) => m.content === null).length });
    expect(JSON.stringify(replies)).not.toMatch(/151\.2|copilot|Yara/);
    expect(JSON.stringify(mine)).not.toContain('about');
    expect(await file(id['Yara Yes'])).toEqual([]);
    const about = () => prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "RomanMessage" WHERE "copilot"::text LIKE ${`%${id['Yara Yes']}%`}`;
    const marked = (await about())[0].n;
    await prisma.$transaction(
      (tx) => executeErasureManifest(tx, { userId: id['Yara Yes'], email: 'x@example.org', tombstoneEmail: `deleted+${id['Yara Yes']}@tombstone.invalid`, now: new Date() }),
      { timeout: 60_000 },
    );
    const rows = await prisma.romanMessage.findMany({ where: { session_id: session, role: 'roman' }, select: { content: true } });
    const blank = rows.filter((r) => r.content === BLANK).length;
    tell('deleted', { marked, blank, replies: rows.length });
    expect(blank).toBe(marked);
    expect((await about())[0].n).toBe(0);
    expect(JSON.stringify(rows)).not.toMatch(/151\.2/);
    await prisma.user.update({ where: { id: id['Yara Yes'] }, data: { deleted_at: new Date() } });
    const next = await ask(head, 'and last week?');
    expect(next.system).not.toContain(HEAD);
    expect((await ask(head, 'How is Yara Yes doing?')).system).not.toContain(HEAD);
  });
});
