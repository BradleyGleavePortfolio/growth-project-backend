// Review cases of the LO lens for growth-project-backend#1438, on real Postgres. Only on a lane, never merged.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { AuditService } from '../../src/audit/audit.service';
import { closedPieces } from '../../src/checkout/dunning-v2/unpaid-plan-pieces';
import { ConsentService } from '../../src/consent/consent.service';
import type { PrismaService } from '../../src/prisma.service';
import { findCoachClient } from '../../src/roman/context/roman-coach-client';
import { RomanCoachClientService, type CoachTurn } from '../../src/roman/context/roman-coach-client.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { FakeConsentReader, fakeOf } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('zz-lo-1438-live: no TEST_DATABASE_URL');
jest.setTimeout(120_000);
const out: string[] = [];
const tell = (what: string, got: unknown) => out.push(`● LIVE ${what} => ${JSON.stringify(got)}`);
const DAY = 86_400_000;

(DB_URL ? describe : describe.skip)('a coach with 40 clients on a Monday', () => {
  const client = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const prisma: PrismaService = fakeOf(client);
  const asked: string[] = [];
  client.$on('query', (e) => void asked.push(e.query));
  const consent = new FakeConsentReader();
  consent.grantAll = true;
  const egress = new AiEgressService(consent);
  const audit = new AuditService(prisma);
  const scope = new SubCoachScopeService(prisma);
  const turns = new RomanCoachClientService(prisma, egress, scope, new ConsentService(prisma, audit, scope), audit);

  const [coach, head, big] = [randomUUID(), randomUUID(), randomUUID()];
  const ids: Record<string, string> = {};
  const chat = randomUUID();
  const person = async (name: string, coach_id: string | null, role: 'coach' | 'student' = 'student', id = randomUUID(), deleted_at: Date | null = null) => {
    await client.user.create({
      data: { id, supabase_id: id, email: `${id}@example.org`, name, role, coach_id, deleted_at },
    });
    if (role === 'student' && !ids[name]) ids[name] = id;
    return id;
  };
  const say = async (message: string, chatId = chat): Promise<CoachTurn> => turns.turnOf(coach, chatId, message);
  const short = (t: CoachTurn) =>
    t.kind === 'client' ? t.block.text.split('\n')[1].split(',')[0] : t.kind === 'ask' ? t.text : [t.kind, 'line' in t ? t.line : undefined];

  beforeAll(async () => {
    await person('Hana Head', null, 'coach', head);
    await person('Cole Reed', head, 'coach', coach);
    await person('Bo Big', null, 'coach', big);
    await client.teamSubCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: coach } });
    for (const n of ['Sarah Kim', 'Sarah Bell', 'Ben Ode', 'May Lee', 'Will Stone', 'Art Diaz', 'Jasmine Rice', 'Monday Okoro', 'Lee Chan', 'Lee Chan'])
      await person(n, coach);
    for (let i = 0; i < 30; i++) await person(`Person${i} Last${i}`, coach);
    await person('Zoe Former', null);
    await person('Dan Gone', coach, 'student', randomUUID(), new Date());
    await person('Dee Lent', head);
    await person('Eve Ended', head);
    await person('Fay Notmine', head);
    for (const [name, unassigned_at] of [['Dee Lent', null], ['Eve Ended', new Date()]] as const)
      await client.subCoachAssignment.create({
        data: { head_coach_id: head, sub_coach_id: coach, client_id: ids[name], unassigned_at },
      });
    for (let i = 0; i < 200; i++) await person(`Many${i} Name${i}`, big);
    await client.romanSession.create({ data: { id: chat, user_id: coach, surface: 'coach', day_key: '2026-12-28' } });
  });
  afterAll(async () => {
    process.stdout.write(`\n${out.join('\n')}\n`);
    await client.$disconnect();
  });

  it('who is read', async () => {
    for (const q of [
      ...['How is Sarah doing?', 'sarah b?', 'How is Sarah Bell?', 'how was the week?', 'and Ben?', 'compare Sarah and Ben'],
      ...['How is May?', 'How is Will doing?', 'how is art', 'chicken with rice', 'How was Monday?', 'what should I do on monday'],
      ...['How is Lee Chan?', 'How is Zoe Former?', 'How is Dan Gone?', 'How is Dee?', 'How is Eve Ended?', 'How is Fay Notmine?'],
      ...['How is Jonas doing?', 'who needs me today'],
    ])
      tell(q, short(await say(q)));
    expect(short(await say('How is Dee?'))).toBe('Dee Lent');
    for (const n of ['Zoe Former', 'Dan Gone', 'Eve Ended', 'Fay Notmine'])
      expect((await say(`How is ${n}?`)).kind).toBe('none');
  });

  it('the cost of one turn, for 3 names and for 200', async () => {
    const few = randomUUID();
    await person('Fred Few', null, 'coach', few);
    for (const n of ['Una One', 'Tim Two', 'Thea Three']) await person(n, few);
    const count = async (who: string, message: string) => {
      asked.length = 0;
      const t = Date.now();
      const { kind } = await turns.turnOf(who, chat, message);
      return { kind, queries: asked.filter((q) => /^SELECT/i.test(q)).length, ms: Date.now() - t };
    };
    await count(few, 'How is Una?');
    tell('cost 3 names, one named', await count(few, 'How is Una?'));
    tell('cost 200 names, one named', await count(big, 'How is Many7?'));
    tell('cost 3 names, nobody', await count(few, 'who needs me today'));
    tell('cost 200 names, nobody', await count(big, 'who needs me today'));
    const names = Array.from({ length: 200 }, (_, i) => ({ id: `${i}`, name: `Many${i} Middle Name${i}` }));
    const t = performance.now();
    findCoachClient(names, 'the plan for a week '.repeat(400));
    tell('ms to look for 200 names in 8,000 letters', Math.round(performance.now() - t));
    expect(names).toHaveLength(200);
  });

  it('a plan closed for want of payment: its days are not days the client missed', async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    const riley = await person('Riley Moss', coach);
    const plan = await client.workoutPlan.create({ data: { coach_id: coach, name: 'Upper B', type: 'strength' } });
    const now = Date.now();
    const buy = async (paid: boolean) => {
      const pkg = await client.coachPackage.create({ data: { coach_id: coach, name: paid ? 'Free start' : 'Strength', amount_cents: 0 } });
      const id = randomUUID();
      await client.clientPurchase.create({
        data: {
          ...{ id, client_user_id: riley, coach_user_id: coach, package_id: pkg.id, amount_cents: 0 },
          ...{ stripe_checkout_session_id: `cs-${id}`, idempotency_key: id, entitlement_active: true },
          status: paid ? 'paid' : 'active',
        },
      });
      return id;
    };
    await buy(true);
    const unpaid = await buy(false);
    await client.dunningState.create({
      data: {
        ...{ purchase_id: unpaid, status: 'active', entered_at: new Date(now - 15 * DAY) },
        ...{ locked_out_at: new Date(now - 5 * DAY), last_failure_reason: 'card_declined' },
      },
    });
    for (const [i, at] of [-4, -3, -2, 2].entries()) {
      const row = await client.clientWorkoutAssignment.create({
        data: {
          ...{ workout_plan_id: plan.id, client_id: riley, assigned_by_coach_id: coach },
          scheduled_for: new Date(new Date(now + at * DAY).toISOString().slice(0, 10)),
        },
      });
      await client.scheduledDrop.create({
        data: {
          ...{ client_purchase_id: unpaid, content_id: `c${i}`, asset_type: 'workout_plan', asset_id: plan.id },
          ...{ cadence_kind: 'immediate', cadence_payload: {}, status: 'delivered', materialised_ref: row.id },
        },
      });
    }
    const closed = await closedPieces(client, riley);
    const t = await say('How is Riley?');
    const lines = t.kind === 'client' ? t.block.text.match(/^(Workouts|Last workout).*$/gm) : t;
    tell('closed days', closed.ids.length);
    tell('block of a closed plan', lines);
    expect(closed.ids).toHaveLength(4);
    expect(String(lines)).not.toMatch(/[1-9] missed|Upper B/);
  });

  it('row security: the mark and the answer are read by the coach alone', async () => {
    const sarah = ids['Sarah Kim'];
    await client.romanMessage.create({
      data: { session_id: chat, user_id: coach, role: 'roman', content: 'Sarah did 5 of 7.', copilot: { about: sarah } },
    });
    const seen = (id: string, role: string) =>
      client.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: id, role: 'authenticated' }));
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
        const rows = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "RomanMessage" WHERE "copilot" IS NOT NULL`);
        return rows[0].n;
      }).catch((e: Error) => e.message.slice(-120));
    const got = [await seen(coach, 'coach'), await seen(sarah, 'student'), await seen(head, 'coach'), await seen(big, 'coach')];
    tell('rows seen by coach, client, head coach, other coach', got);
    expect(got.slice(1)).toEqual([0, 0, 0]);
    tell('follow-up after the mark', short(await say('and last week?')));
    consent.grantAll = false;
    tell('follow-up when AI help is off', short(await say('and last week?')));
    tell('named when AI help is off', short(await say('How is Sarah Kim?')));
    consent.grantAll = true;
    await client.user.update({ where: { id: sarah }, data: { coach_id: null } });
    tell('follow-up when the client left', short(await say('and last week?')));
  });
});
