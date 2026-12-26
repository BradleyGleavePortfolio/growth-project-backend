// LS lens, #1438, on real Postgres: the real roster, scopes, AI help ledger, gate, reads, Roman turn, row rules,
// deletion and export. Three coaches: ANA (own roster), HEAD, and SUB, who has a seat with HEAD and one delegated client.
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import {
  CLIENT_AI_CONSENT_COPY_SHA256,
  CLIENT_AI_CONSENT_VERSION,
  COACH_AI_CONSENT_COPY_SHA256,
} from '../../src/ai-consent/ai-consent.constants';
import { AiConsentService } from '../../src/ai-consent/ai-consent.service';
import { AiEgressService, AnthropicHandle, type AnthropicMessagesClient } from '../../src/ai-egress/ai-egress.service';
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
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
jest.setTimeout(300_000);
const say = (kind: string, value: unknown) => process.stdout.write(`LSOUT ${kind} ${JSON.stringify(value)}\n`);
const DAY = 86_400_000;

type Who = 'ANA' | 'HEAD' | 'SUB' | 'GONE';
/** key, name, coach, weight (its own number), what else */
const CLIENTS = [
  ['own', 'Sarah Kim', 'ANA', 111.1],
  ['twin', 'Sarah Bell', 'ANA', 122.2],
  ['off', 'Olga Reed', 'ANA', 133.3],
  ['never', 'Nora Fox', 'ANA', 144.4],
  ['deleted', 'Dina Moss', 'ANA', 155.5],
  ['head', 'Hugo Lane', 'HEAD', 166.6],
  ['lent', 'Lena Holt', 'HEAD', 177.7],
  ['back', 'Bruno Vale', 'HEAD', 188.8],
  ['moved', 'Maya Cole', 'HEAD', 199.9],
  ['isCoach', 'Carl Nash', 'ANA', 210.1],
] as const;
type Key = (typeof CLIENTS)[number][0];

(DB_URL ? describe : describe.skip)('a coach asks about a client, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const coach = { ANA: randomUUID(), HEAD: randomUUID(), SUB: randomUUID(), GONE: randomUUID() } as Record<Who, string>;
  const id = Object.fromEntries(CLIENTS.map(([k]) => [k, randomUUID()])) as Record<Key, string>;
  const consent = new AiConsentService(prisma);
  const egress = new AiEgressService(consent);
  const audit = new AuditService(prisma);
  const scope = new SubCoachScopeService(prisma);
  const scopes = new ConsentService(prisma, audit, scope);
  const svc = new RomanCoachClientService(prisma, egress, scope, scopes, audit);
  const model = makeStubModel('Fine.');
  const roman: RomanService = Reflect.construct(RomanService, [
    prisma, egress, AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>(model.client)),
    new RomanClientContextService(prisma, new FakeSafetyIntakeSource(), egress), audit, null, null, null, null, null, svc,
  ]);
  const env = { ...process.env };

  const token = (k: Key) => `note-of-${k}`;
  const people = Object.fromEntries(CLIENTS.map(([k, name]) => [k, name])) as Record<Key, string>;
  /** Whose words or numbers stand in a text. */
  const whose = (text: string) =>
    CLIENTS.filter(([k, , , lb]) => text.includes(token(k)) || text.includes(`own-of-${k}`) || text.includes(`${lb} lb`) || text.includes(`plan-${k}`)).map(([k]) => k);

  beforeAll(async () => {
    process.env.FEATURE_AI_CONSENT_LEDGER_ENABLED = 'true';
    process.env.FEATURE_ROMAN_CHAT_ENABLED = 'true';
    const user = (uid: string, name: string, role: 'coach' | 'student', coach_id: string | null) =>
      prisma.user.create({ data: { id: uid, supabase_id: uid, email: `${uid}@example.org`, name, role, coach_id } });
    await user(coach.ANA, 'Ana Coach', 'coach', null);
    await user(coach.HEAD, 'Head Coach', 'coach', null);
    await user(coach.SUB, 'Sub Coach', 'coach', coach.HEAD);
    for (const c of ['ANA', 'HEAD', 'SUB'] as const)
      await consent.decideCoach(coach[c], 'grant', { version: 'coach-ai-v1', copy_sha256: COACH_AI_CONSENT_COPY_SHA256 });
    const at = (days: number) => new Date(Date.now() + days * DAY);
    const dateOf = (days: number) => new Date(at(days).toISOString().slice(0, 10));
    for (const [n, [k, name, by, lb]] of CLIENTS.entries()) {
      const c = coach[by];
      await user(id[k], name, k === 'isCoach' ? 'coach' : 'student', c);
      await prisma.userProfile.create({
        data: { user_id: id[k], dietary_restrictions: [`food-of-${k}`], dietary_pattern: 'none', equipment_access: ['gym'], onboardingCompleted: true },
      });
      await prisma.weightLog.create({ data: { user_id: id[k], date: dateOf(-2), weight_lbs: lb } });
      await prisma.weightLog.create({ data: { user_id: id[k], date: dateOf(-20), weight_lbs: lb + 3 } });
      await prisma.checkIn.create({ data: { user_id: id[k], date: dateOf(-2), mood: 4, energy: 3, soreness: 2, sleep_hours: 7, notes: token(k) } });
      const food = await prisma.foodItem.create({
        data: { name: `food ${k}`, serving_description: '1', serving_size_grams: 100, calories: 1500 + n * 100, protein_g: 100 + n, carbs_g: 1, fat_g: 1 },
      });
      await prisma.loggedFoodEntry.create({ data: { user_id: id[k], date: dateOf(-2), meal_type: 'lunch', food_item_id: food.id } });
      await prisma.macroTarget.create({ data: { client_id: id[k], coach_id: c, calories_kcal: 2000 + n * 100, protein_g: 140, carbs_g: 200, fats_g: 60, effective_from: at(-9) } });
      const plan = await prisma.workoutPlan.create({ data: { coach_id: c, name: `plan-${k}`, type: 'strength' } });
      for (const [d, done] of [[-3, true], [-2, false], [2, false]] as const)
        await prisma.clientWorkoutAssignment.create({
          data: { workout_plan_id: plan.id, client_id: id[k], assigned_by_coach_id: c, scheduled_for: at(d), completed_at: done ? at(d) : null },
        });
      await prisma.workoutSession.create({ data: { user_id: id[k], date: dateOf(-1), workout_name: `own-of-${k}`, workout_type: 'strength', duration_minutes: 30 } });
      await prisma.coachingSession.create({
        data: { coach_id: c, client_id: id[k], title: 's', status: 'scheduled', start_at: at(3 + n), end_at: new Date(at(3 + n).getTime() + 1_800_000) },
      });
      await prisma.coachAlert.create({ data: { coach_id: c, client_id: id[k], alert_type: 'community_photo_safety', message: `alert-of-${k}` } });
      await prisma.coachAlert.create({ data: { coach_id: c, client_id: id[k], alert_type: 'roman_crisis_reply', message: `roman-alert-of-${k}` } });
      if (k !== 'never') await consent.grant(id[k], { version: CLIENT_AI_CONSENT_VERSION, copy_sha256: CLIENT_AI_CONSENT_COPY_SHA256 });
    }
    await consent.withdraw(id.off);
    await prisma.user.update({ where: { id: id.deleted }, data: { deleted_at: new Date() } });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: coach.HEAD, sub_coach_id: coach.SUB } });
    for (const [k, over] of [['lent', null], ['back', new Date()], ['moved', null]] as const)
      await prisma.subCoachAssignment.create({ data: { head_coach_id: coach.HEAD, sub_coach_id: coach.SUB, client_id: id[k], unassigned_at: over } });
    // Lent to SUB, then moved from HEAD to ANA: the open delegation stays behind.
    await prisma.user.update({ where: { id: id.moved }, data: { coach_id: coach.ANA } });
  });
  afterAll(async () => {
    process.env = env;
    await prisma.$disconnect();
  });

  const chats = new Map<string, Awaited<ReturnType<typeof roman.openOrResumeSession>>>();
  const ask = async (who: Who, text: string, reply: string | null = 'Fine.') => {
    const caller = { id: coach[who], role: 'coach' };
    const session = chats.get(who) ?? (await roman.openOrResumeSession(caller, 'coach'));
    chats.set(who, session);
    if (reply !== null) model.enqueue(reply);
    const before = model.calls.length;
    await roman.appendMessage(caller, session.id, { role: 'user', content: text });
    let shown = '';
    for await (const chunk of roman.streamAssistantTurn(caller, session, { userMessage: text })) if (chunk.type === 'done') shown = chunk.text ?? '';
    const call = model.calls[before]?.body;
    return { text: shown, system: call ? String(call.system) : '', sent: call ? JSON.stringify(call.messages) : '' };
  };

  it('each coach and each client: only that client, only for their coach now, only with AI help', async () => {
    const seen: Record<string, string> = {};
    for (const who of ['ANA', 'HEAD', 'SUB'] as const)
      for (const [k, name] of CLIENTS) {
        const turn = await svc.turnOf(coach[who], 'no-chat', `How is ${name} doing?`);
        if (turn.kind === 'client') {
          expect(turn.about).toBe(id[k]);
          expect(whose(turn.block.text)).toEqual([k]);
          expect(turn.block.text).toContain(`food-of-${k}`);
          expect(turn.block.text).toContain(`own-of-${k}`);
          expect(turn.block.text).not.toMatch(/alert-of|roman/i);
        }
        seen[`${who} ${k}`] = turn.kind;
      }
    say('LIVE-WHO', seen);
    expect(Object.entries(seen).filter(([, kind]) => kind === 'client').map(([k]) => k).sort()).toEqual(
      ['ANA moved', 'ANA own', 'ANA twin', 'HEAD back', 'HEAD head', 'HEAD lent', 'SUB lent'].sort(),
    );
    expect([seen['ANA off'], seen['ANA never']]).toEqual(['held', 'held']);
    const own = await svc.turnOf(coach.ANA, 'no-chat', 'How is Sarah Kim?');
    const lent = await svc.turnOf(coach.SUB, 'no-chat', 'How is Lena?');
    say('LIVE-BLOCK', [own, lent].map((t) => (t.kind === 'client' ? t.block : t)));
  });

  it('whole turns, with a client who moves, one who takes AI help back, and what later turns send', async () => {
    const one = await ask('ANA', 'How is Sarah Kim?', 'Weight is 111.1 lb.');
    expect(whose(one.system)).toEqual(['own']);
    const maya = await ask('ANA', 'How is Maya?', 'Weight is 199.9 lb. Last time it was 111.1 lb.');
    expect(maya.text).toBe('Weight is 199.9 lb.');
    expect(whose(maya.system + maya.sent)).toEqual(['moved']);
    await consent.withdraw(id.moved);
    const later = await ask('ANA', 'and last week?', 'I cannot see that.');
    expect(whose(later.system + later.sent)).toEqual([]);
    const held = await ask('ANA', 'How is Maya?', 'I cannot see that.');
    say('LIVE-HELD', held.text);
    const back = await ask('ANA', 'How is Sarah Kim?', 'Weight is 111.1 lb.');
    expect(whose(back.system + back.sent)).toEqual(['own']);
    await prisma.user.update({ where: { id: id.own }, data: { coach_id: coach.HEAD } });
    const gone = await ask('ANA', 'and the food?', 'I cannot see that.');
    expect(whose(gone.system + gone.sent)).toEqual([]);
    // Sarah Kim has left: the whole name is nobody now, and not the other Sarah.
    const other = await ask('ANA', 'How is Sarah Kim?', 'Weight is 122.2 lb.');
    say('LIVE-LEFT', { whose: whose(other.system), text: other.text });
    expect(whose(other.system + other.sent)).toEqual([]);
    await prisma.user.update({ where: { id: id.own }, data: { coach_id: coach.ANA } });
    const two = await ask('ANA', 'How is Sarah?', null);
    say('LIVE-ASK', two.text);
  });

  it('two coaches at once, each with a client of their own', async () => {
    const from = model.calls.length;
    await Promise.all([ask('HEAD', 'How is Hugo?', 'Weight is 166.6 lb.'), ask('SUB', 'How is Lena?', 'Weight is 177.7 lb.')]);
    const calls = model.calls.slice(from).map(({ body }) => ({ asked: JSON.stringify(body.messages), whose: whose(String(body.system)), alert: String(body.system).includes('A safety alert is open since') }));
    say('LIVE-AT-ONCE', calls);
    expect(calls).toHaveLength(2);
    expect(calls.find((c) => c.asked.includes('Hugo'))).toMatchObject({ whose: ['head'], alert: true });
    expect(calls.find((c) => c.asked.includes('Lena'))).toMatchObject({ whose: ['lent'], alert: false });
  });

  it('row rules: the chat and its mark are read by that coach only', async () => {
    const as = <R>(uid: string, role: string, query: (tx: Prisma.TransactionClient) => Promise<R>) =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, uid);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
        await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: uid, role: 'authenticated' }));
        return query(tx);
      });
    const marked = (uid: string, role: string) =>
      as(uid, role, (tx) => tx.romanMessage.count({ where: { copilot: { not: Prisma.DbNull } } }));
    const n = {
      ANA: await marked(coach.ANA, 'coach'), HEAD: await marked(coach.HEAD, 'coach'), SUB: await marked(coach.SUB, 'coach'),
      own: await marked(id.own, 'student'), lent: await marked(id.lent, 'student'),
    };
    say('LIVE-RLS', n);
    expect(n.ANA).toBeGreaterThan(3);
    expect([n.HEAD, n.SUB, n.own, n.lent]).toEqual([1, 1, 0, 0]);
    const erased = await as(id.own, 'student', (tx) =>
      tx.$executeRaw`UPDATE "RomanMessage" SET "content" = 'x' WHERE "copilot" -> 'about' @> to_jsonb(${id.own}::text)`);
    expect(erased).toBe(0);
  });

  it('the audit rows: one for each turn that read a client, ids only', async () => {
    await new Promise((r) => setTimeout(r, 300));
    const rows = await prisma.auditLog.findMany({ where: { action: 'coach.viewed_client_data' } });
    say('LIVE-AUDIT', { rows: rows.length, first: { ...rows[0], id: 0 } });
    expect(JSON.stringify(rows.map((r) => r.metadata))).not.toMatch(/Sarah|lb|How/);
    expect(rows.filter((r) => [id.off, id.never, id.deleted, id.isCoach].includes(String(r.target_user_id)))).toEqual([]);
  });

  it('SQL of one turn, for a roster of 6 and of 206', async () => {
    const count = async () => {
      const p = new PrismaService({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
      let n = 0;
      Reflect.apply(Reflect.get(p, '$on'), p, ['query', (q: { query: string }) => void (/^SELECT/i.test(q.query) && n++)]);
      const sc = new SubCoachScopeService(p);
      const s = new RomanCoachClientService(p, new AiEgressService(new AiConsentService(p)), sc, new ConsentService(p, audit, sc), audit);
      const from = Date.now();
      const t = await s.turnOf(coach.ANA, 'no-chat', 'How is Sarah Bell?');
      const ms = Date.now() - from;
      await new Promise((r) => setTimeout(r, 200));
      await p.$disconnect();
      return { kind: t.kind, n, ms };
    };
    const small = await count();
    await prisma.user.createMany({
      data: Array.from({ length: 200 }, (_, i) => {
        const uid = randomUUID();
        return { id: uid, supabase_id: uid, email: `${uid}@example.org`, name: `Person${i} Last${i}`, role: 'student' as const, coach_id: coach.ANA };
      }),
    });
    say('LIVE-SQL', { small, big: await count() });
  });

  it("the coach's export, and the client's", async () => {
    const svcX = new DataExportService(prisma);
    const build = async (uid: string) =>
      JSON.parse((await Reflect.apply(Reflect.get(svcX, '_buildArchive'), svcX, [uid, randomUUID()])).buffer.toString('utf8'));
    const of = await build(coach.ANA);
    const roman = JSON.stringify(of.roman_messages);
    say('LIVE-EXPORT', of.roman_messages.map((m: { role: string; content: string | null }) => [m.role, m.content]));
    expect(roman).not.toMatch(/\d lb|copilot|about/);
    say('LIVE-EXPORT-REST', { copilot: JSON.stringify(of).includes('"about"') });
    const client = await build(id.own);
    say('LIVE-EXPORT-CLIENT', { has_answers: JSON.stringify(client).includes('111.1 lb') });
  });

  it("a client's account deletion, after real turns", async () => {
    const before = await prisma.romanMessage.findMany({ where: { user_id: coach.ANA }, orderBy: { created_at: 'asc' }, select: { role: true, content: true, copilot: true } });
    await prisma.$transaction(
      (tx) => executeErasureManifest(tx, { userId: id.own, email: `${id.own}@example.org`, tombstoneEmail: `deleted+${id.own}@tombstone.invalid`, now: new Date() }),
      { timeout: 120_000 },
    );
    const after = await prisma.romanMessage.findMany({ where: { user_id: coach.ANA }, orderBy: { created_at: 'asc' }, select: { role: true, content: true, copilot: true } });
    say('LIVE-ERASE', after.map((m, i) => [m.role, before[i].content === m.content ? 'kept' : 'blank', m.content.slice(0, 80)]));
    expect(JSON.stringify(after)).not.toContain(id.own);
    expect(after.filter((m) => m.role === 'roman').map((m) => m.content).join('\n')).not.toMatch(/111\.1|Sarah Kim/);
  });
  void people;
});
