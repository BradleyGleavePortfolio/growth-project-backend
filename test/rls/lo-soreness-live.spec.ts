/** LO probe, throwaway: one client who sends one line every evening, one who gives every number, on the real tables. */
import { randomUUID } from 'crypto';
import type { AuditService } from '../../src/audit/audit.service';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { WorkoutContextService } from '../../src/ai/context/workout-context.service';
import { CheckInsService } from '../../src/check-ins/check-ins.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrismaService } from '../../src/prisma.service';
import { renderClientContext } from '../../src/roman/context/roman-client-context.renderer';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../../src/roman/tools/roman-read-tools';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Deps<C extends abstract new (...args: never[]) => unknown> = ConstructorParameters<C>;

(DB_URL ? describe : describe.skip)('LO: soreness on the real tables', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const stub = <T>(part: object) => part as T;
  const audit = stub<AuditService>({ write: async () => undefined });
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, audit, scope);
  const coach = new CoachService(prisma, audit, consent, scope);
  const older = new ClientAIContextService(prisma);
  const checkIns = new CheckInsService(prisma, stub<Deps<typeof CheckInsService>[1]>({ emit: () => undefined }), undefined, older, consent);
  const sent: Array<{ system: string; user: string }> = [];
  const anthropic = {
    completeStructured: async (req: { system: string; user: string }) => {
      sent.push(req);
      return { data: { summary: 's', wins: [], concerns: [], suggested_actions: [], questions_for_coach: [], weeks: 1, days_per_week: 1, days: [], coach_notes: '' }, modelUsed: 'live-test', tokensIn: 1, tokensOut: 1 };
    },
  };
  const ai = new CoachAIService(prisma, stub<Deps<typeof CoachAIService>[1]>({ isReady: () => true }), stub<Deps<typeof CoachAIService>[2]>(anthropic),
    new ClientContextService(prisma), stub<Deps<typeof CoachAIService>[4]>({}), new WorkoutBuilderService(prisma), undefined, new WorkoutContextService(prisma), consent);
  const roman = new RomanClientContextService(prisma, new FakeSafetyIntakeSource(), grantAllEgress());
  const tools = new RomanReadToolbox(prisma, new RomanTimelineReader(prisma, grantAllEgress()));
  const [F, A, B] = [randomUUID(), randomUUID(), randomUUID()];
  const now = new Date();
  const day = (back: number) => new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);
  const student = (id: string) => ({ id, role: 'student' });
  const wire = <T>(v: T) => JSON.parse(JSON.stringify(v));

  /** Everything a model or the app gets about one client's check-ins. */
  const all = async (id: string) => {
    sent.length = 0;
    const facts = renderClientContext((await roman.build(student(id), now)).context).rendered;
    const history = (await tools.run(student(id), 'read_history', { from: day(8), to: day(0), kinds: ['check_in'] }, { now })).content;
    await ai.generateClientInsight(F, { clientId: id });
    await ai.generateWorkoutProgram(F, { clientId: id, weeks: 1, daysPerWeek: 1 });
    const ctx = await older.buildFresh(id);
    const line = await coach.getClientTimeline(F, id, 90, 'coach');
    if ('error' in line) throw new Error('timeline refused');
    return {
      told: { facts, history, insight: sent[0].system + sent[0].user, program: sent[1].system + sent[1].user, olderText: older.renderForPrompt(ctx) },
      app: wire({
        structured: ctx.recent_check_ins,
        mine: await checkIns.listForClient(id, {}),
        one: [await checkIns.getOneForClient(id, String((await checkIns.listForClient(id, {}))[0].id))],
        coach: await checkIns.listForClientByCoach(F, id, {}, 'coach'),
        rows: line.checkIns,
        events: line.events.filter((e) => e.type === 'check_in').map((e) => e.ref),
      }) as Record<string, Array<Record<string, unknown>>>,
    };
  };

  beforeAll(async () => {
    for (const [id, role, coach_id] of [[F, 'coach', null], [A, 'student', F], [B, 'student', F]] as const)
      await prisma.user.create({ data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role, coach_id } });
    const lines = ['Legs sore from squats.', 'Slept badly.', 'Good day.', 'Long shift.', 'Walked 5 km.', 'Tired.', 'Back at it.'];
    for (let i = 6; i >= 0; i--) await checkIns.upsertForClient(A, { date: day(i), notes: lines[i] });
    for (let i = 4; i >= 0; i--)
      await checkIns.upsertForClient(B, { date: day(i), mood: i + 1, energy: 5 - i, sleep_hours: 5.5 + i, weight_kg: 80.25 + i, notes: `Day ${i}` });
    // B's rows came from an import: 1 to 5.
    for (let i = 4; i >= 0; i--) await prisma.checkIn.updateMany({ where: { user_id: B, date: new Date(day(i)) }, data: { soreness: i + 1 } });
  });
  afterAll(() => prisma.$disconnect());

  it('A, one line each evening: no soreness and no number that was not given', async () => {
    const { told, app } = await all(A);
    for (const [name, text] of Object.entries(told)) {
      expect([name, /soreness/i.test(text)]).toEqual([name, false]);
    }
    const factRows = JSON.parse(/"check_ins":(\[[^\]]*\])/.exec(told.facts)![1]);
    console.log('LO FACTS A ' + JSON.stringify(factRows, null, 1));
    console.log('LO FACTS A quality ' + /"data_quality":\{[^}]*\}/.exec(told.facts)?.[0]);
    console.log('LO HISTORY A ' + told.history);
    console.log('LO INSIGHT A ' + told.insight.slice(told.insight.indexOf('"recent_check_ins"'), told.insight.indexOf('"recent_check_ins"') + 900));
    console.log('LO PROGRAM A ' + told.program.slice(told.program.indexOf('WORKOUT_CONTEXT:'), told.program.indexOf('CLIENT_CONTEXT:\n')));
    console.log('LO OLDER A ' + told.olderText.split('\n').filter((l) => /check_in/.test(l)).join('\n'));
    console.log('LO APP A ' + JSON.stringify(Object.fromEntries(Object.entries(app).map(([k, v]) => [k, v[0]])), null, 1));
    expect(factRows).toHaveLength(7);
    for (const r of factRows) expect(Object.values(r).filter((v) => typeof v === 'number')).toEqual([]);
    for (const e of JSON.parse(told.history).events) expect(Object.values(e).filter((v) => typeof v === 'number')).toEqual([]);
    for (const [name, rows] of Object.entries(app))
      for (const r of rows) expect([name, 'soreness' in r, r.soreness]).toEqual([name, true, null]);
    expect((await prisma.checkIn.findMany({ where: { user_id: A } })).map((r) => r.soreness)).toEqual(Array(7).fill(0));
  });

  it('B, every number given: each is still there, unchanged, in every reader', async () => {
    const { told, app } = await all(B);
    const stored = wire(await prisma.checkIn.findMany({ where: { user_id: B }, orderBy: { date: 'desc' } })) as Array<Record<string, unknown>>;
    for (const name of ['mine', 'coach', 'rows', 'events']) {
      // The whole stored row, no field lost, no field changed.
      expect(app[name].map((r) => { const { streak: _s, ...rest } = r; return rest; })).toEqual(stored);
    }
    expect(app.one[0]).toEqual(stored[0]);
    const nums = (r: Record<string, unknown>, keys: string[]) => keys.map((k) => r[k]);
    const K = ['mood', 'energy', 'soreness', 'sleep_hours'];
    expect(app.structured.map((r) => nums(r, K))).toEqual(stored.slice(0, app.structured.length).map((r) => nums(r, K)));
    const facts = JSON.parse(/"check_ins":(\[[^\]]*\])/.exec(told.facts)![1]) as Array<Record<string, unknown>>;
    expect(facts.map((r) => nums(r, K))).toEqual(stored.map((r) => nums(r, K)));
    const history = (JSON.parse(told.history).events as Array<Record<string, unknown>>).reverse();
    expect(history.map((r) => nums(r, K))).toEqual(stored.map((r) => nums(r, K)));
    const insight = JSON.parse(/"recent_check_ins":\s*(\[[^\]]*\])/.exec(told.insight)![1]) as Array<Record<string, unknown>>;
    expect(insight.map((r) => nums(r, K))).toEqual(stored.slice(0, 3).map((r) => nums(r, K)));
    const program = JSON.parse(/"check_ins":\s*(\[[^\]]*\])/.exec(told.program)![1]) as Array<Record<string, unknown>>;
    expect(program.map((r) => nums(r, ['energy', 'soreness', 'sleep_hours']))).toEqual(stored.slice(0, 2).map((r) => nums(r, ['energy', 'soreness', 'sleep_hours'])));
    console.log('LO FACTS B ' + JSON.stringify(facts));
  });

  it('the snapshot kept with a new draft has no soreness for A', async () => {
    const drafts = await prisma.aIDraft.findMany({ where: { clientId: A } });
    expect(drafts.length).toBeGreaterThan(0);
    for (const d of drafts) expect(JSON.stringify(d.inputContext)).not.toMatch(/soreness/);
  });

  it('an edit of the day keeps an imported answer, and the export is a copy', async () => {
    const out = await checkIns.upsertForClient(B, { date: day(0), mood: 5 });
    expect([out.mood, out.soreness]).toEqual([5, 1]);
    const { buffer } = await new DataExportService(prisma)['_buildArchive'](A, 'export-1');
    const file = JSON.parse(buffer.toString('utf8')) as { check_ins: Array<{ soreness: number }> };
    expect(file.check_ins.map((r) => r.soreness)).toEqual(Array(7).fill(0));
  });
});
