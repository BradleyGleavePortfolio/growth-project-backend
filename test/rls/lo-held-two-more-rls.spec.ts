/** LO seat, growth-project-backend#1420: own cases on live Postgres, head and main side by side. Never merge. */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import * as turnHead from '../../src/copilot/copilot-turn';
import * as turnMain from '../../src/copilot/copilot-turn.main';
import { computeMacros, resolveMacroInputs, type MacroInputs } from '../../src/macros/macro-calculator';
import { MacrosService as CoachHead } from '../../src/macros/macros.service';
import { MacrosService as CoachMain } from '../../src/macros/macros.service.main';
import { CONSULT_CONSENT_V20, consultConsentTextSha256 } from '../../src/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src/onboarding/consultation-answers';
import { parseFixture } from '../../src/onboarding/consultation-programs';
import { OnboardingService as EndHead } from '../../src/onboarding/onboarding.service';
import { OnboardingService as EndMain } from '../../src/onboarding/onboarding.service.main';
import { PrismaService } from '../../src/prisma.service';
import { ProfileService as ProfileHead } from '../../src/profile/profile.service';
import { ProfileService as ProfileMain } from '../../src/profile/profile.service.main';
import { RomanClientContextService as RomanHead } from '../../src/roman/context/roman-client-context.service';
import { RomanClientContextService as RomanMain } from '../../src/roman/context/roman-client-context.service.main';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { postCheckRomanReply as checkHead } from '../../src/roman/guardrails/roman-post-check';
import { postCheckRomanReply as checkMain } from '../../src/roman/guardrails/roman-post-check.main';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl() as string;
const ROOT = join(__dirname, '../..');
const DAY = 86_400_000;
const pooled = (url: string) => `${url}${url.includes('?') ? '&' : '?'}connection_limit=12`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const ago = (days: number) => new Date(Date.now() - days * DAY);
const born = (years: number, birthday = 30) => {
  const d = ago(birthday);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return day(d);
};
const lines: string[] = [];
const say = (what: string, o: unknown) => lines.push(`LOOUT ${what} :: ${JSON.stringify(o)}`);
const target = (kcal: number, over: object = {}) => ({
  calories_kcal: kcal, protein_g: 140, carbs_g: 180, fats_g: 60, notes: 'Eggs at breakfast.', ...over,
});
const PERSON: MacroInputs = {
  weight_lbs: 150, height_cm: 165, age_years: 36, sex: 'female', activity_level: 'moderate', goal: 'fat_loss',
};
const kcal = (over: Partial<MacroInputs> = {}) => computeMacros({ ...PERSON, ...over }).calories;
const keep = (over: Partial<MacroInputs> = {}) => kcal({ goal: 'maintenance', ...over });
const NO = Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no']));
const ANSWERS = {
  G1: 'fat_loss', B1: 'female', B2: born(36), B3: { height_cm: 165, weight_lbs: 150, unit: 'imperial' },
  L1: 'moderate', T1: 'beginner', T3: 'no', S1: '3', S3: 'gym', N1: 'none', N2: ['nothing'], ...NO,
};
type Coach = { createForClient: CoachHead['createForClient'] };
type End = { complete: EndHead['complete']; saveConsultation: EndHead['saveConsultation'] };
type Profile = { updateProfile: ProfileHead['updateProfile'] };
type Kit = { end: End; coach: Coach; profile: Profile };

describe('LO: a held number, several savers in one moment', () => {
  const prisma = new PrismaService({ datasources: { db: { url: pooled(DB_URL) } } });
  const wb = new WorkoutBuilderService(prisma);
  const sub = new SubCoachScopeService(prisma);
  const H: Kit = { end: new EndHead(prisma, wb, sub), coach: new CoachHead(prisma), profile: new ProfileHead(prisma) };
  const M: Kit = { end: new EndMain(prisma, wb, sub), coach: new CoachMain(prisma), profile: new ProfileMain(prisma) };
  const KITS: Record<string, Kit> = {
    head: H, main: M,
    'end undone': { ...H, end: M.end },
    'coach undone': { ...H, coach: M.coach },
    'profile undone': { ...H, profile: M.profile },
  };
  const reader = new CoachHead(prisma);
  const intake = new RomanConsultationIntakeSource(prisma);
  const romans = { head: new RomanHead(prisma, intake, grantAllEgress()), main: new RomanMain(prisma, intake, grantAllEgress()) };
  const nothingShared = { grantedScopesByClient: async () => new Map() };
  const turns = {
    head: new turnHead.CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress()),
    main: new turnMain.CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress()),
  };
  const K = randomUUID();
  const user = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    await prisma.user.create({ data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role, coach_id } });
    return id;
  };
  const answer = (k: Kit, id: string, answers: Record<string, unknown>, now?: Date) =>
    k.end.saveConsultation(id, { version: CONSULTATION_VERSION, answers }, now);
  const joined = async (now = new Date(), coach: string | null = K) => {
    const id = await user('student', coach);
    const copy_version = CONSULT_CONSENT_V20;
    const agreed = { agreed: true, agreed_at: now.toISOString(), plan_renewal_offers: false };
    await answer(H, id, { P0: { ...agreed, copy_version, text_sha256: consultConsentTextSha256(copy_version) } }, now);
    return id;
  };
  const answered = async (k: Kit, id: string, over: Record<string, unknown> = {}, now = new Date()) => {
    await answer(k, id, { ...ANSWERS, C1: day(new Date()), ...over }, now);
    return id;
  };
  const rows = (id: string) => prisma.macroTarget.findMany({ where: { client_id: id }, orderBy: { effective_from: 'asc' } });
  /** The number read now and tomorrow, and the least that is safe for the profile as it stands. */
  const look = async (id: string) => {
    const now = (await reader.getCurrentForSelf(id))?.calories_kcal ?? null;
    const next = await prisma.macroTarget.findFirst({
      where: { client_id: id, archived_at: null, effective_from: { lte: ago(-1) } }, orderBy: { effective_from: 'desc' },
    });
    const p = await prisma.userProfile.findUnique({ where: { user_id: id } });
    const i = await prisma.clientOnboardingIntake.findUnique({ where: { client_id: id } });
    const r = resolveMacroInputs(p ?? {}, new Date());
    if (!r.ok) throw new Error('no profile');
    const m = computeMacros({ ...r.inputs, screening_yes: i?.screening_any_yes === true });
    const least = Math.max(m.floor_kcal, m.maintenance_hold || r.inputs.age_years < 18 ? m.tdee : 0);
    return { now, tomorrow: next?.calories_kcal ?? now, least, own: p?.macro_target_calories, safe: (now ?? 0) >= least && (next?.calories_kcal ?? now ?? 0) >= least };
  };
  const heldUp = async (
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    work: Array<() => Promise<unknown>>,
    last?: (tx: Prisma.TransactionClient) => Promise<unknown>,
    waiting = true,
  ) => {
    let [release, held] = [() => {}, () => {}];
    const released = new Promise<void>((r) => (release = r));
    const holding = new Promise<void>((r) => (held = r));
    const blocker = prisma.$transaction(async (tx) => { await hold(tx); held(); await released; await last?.(tx); }, { timeout: 60_000, maxWait: 10_000 });
    await holding;
    const running: Array<Promise<unknown>> = [];
    for (const start of work) {
      running.push(start());
      const until = Date.now() + (waiting ? 20_000 : 1_500);
      for (;;) {
        const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n"
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (n >= running.length) break;
        if (Date.now() > until) { if (waiting) throw new Error('nobody waited'); break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await blocker;
    return Promise.all(running);
  };
  const lockProfile = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
  const lockClient = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  const outcome = async (p: Promise<unknown>) => {
    try { await p; return 'taken'; } catch (e) {
      const r = e as { status?: number; message?: string; code?: string };
      return `${r.status ?? r.code ?? 'fault'}: ${r.message ?? ''}`.slice(0, 160);
    }
  };

  beforeAll(async () => {
    await user('coach', null, K);
    const only = (dir: string, name: RegExp) => join(ROOT, dir, readdirSync(join(ROOT, dir)).filter((f) => name.test(f))[0]);
    const raw = readFileSync(only('seed', /-programs\.v1\.json$/), 'utf8');
    await prisma.exerciseCatalogItem.createMany({
      data: parseFixture(raw).exercise_slugs.map((slug) => ({ slug, name: slug, category: 'strength', primary_muscle: 'full body' })),
      skipDuplicates: true,
    });
    const seed: { seedConsultationPrograms: (...a: unknown[]) => Promise<unknown> } = await import(only('scripts', /^seed-.*-programs\.ts$/));
    await seed.seedConsultationPrograms(prisma, raw, { env: {}, coachId: K, allMembersName: 'All members', dryRun: false, house: true });
  }, 120_000);
  afterAll(async () => {
    process.stdout.write(`\n${lines.join('\n')}\n`);
    await prisma.$disconnect();
  });

  it('G: a yes and a goal that has nothing to take away', async () => {
    for (const G1 of ['maintenance', 'performance', 'muscle_gain', 'fat_loss']) {
      const o: Record<string, unknown> = {};
      for (const P3 of ['yes', 'no']) {
        const id = await answered(H, await joined(), { P3, G1 });
        await H.end.complete(id);
        const { context } = await romans.head.buildFresh({ id, role: 'student' });
        o[P3] = [context.targets.calories, context.macro_method.held];
      }
      say(`G goal ${G1}`, o);
    }
  }, 60_000);
  it('H: 18 today where the client lives, 17 still in UTC', async () => {
    const zone = 'Pacific/Auckland';
    const there = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    const id = await joined();
    await prisma.user.update({ where: { id }, data: { timezone: zone } });
    await answered(H, id, { B2: `${Number(there.slice(0, 4)) - 18}${there.slice(4)}` });
    await H.end.complete(id);
    const { context } = await romans.head.buildFresh({ id, role: 'student' });
    const facts = await turns.head.facts(id, context);
    const asked = turnHead.copilotChange({ kind: 'set_calorie_target', to_kcal: 1700, reason: 'A change.' }, facts);
    say('H birthday', { there, utc: day(new Date()), age: context.identity.age_years, kcal: context.targets.calories, held: context.macro_method.held, least: facts.floor, offered: !!asked, by_hand: await outcome(H.coach.createForClient(K, id, target(1700))) });
  }, 60_000);
});

describe('LO: F, sentences through the check, head beside main', () => {
  const ctx = (calories: number, held: boolean, floor = 1200) =>
    fakeOf<Parameters<typeof checkHead>[1]['context'] & object>({
      targets: { source: 'onboarding_calculated', calories, protein_g: 140, carbs_g: 180, fat_g: 60 },
      today: { kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2, remaining_kcal: calories - 780, remaining_protein_g: 78, remaining_carbs_g: 100, remaining_fat_g: 40 },
      last_7_days: { avg_kcal_on_logged_days: null, avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
      macro_method: { floor_kcal: floor, held },
      coach: { has_coach: true, coach_first_name: 'Live' },
      kcal_facts: { intake_entries_today: [], intake_past_days: [], burned_today: [320], burned_past: [280, 300], meal_plan: [] },
    } as never);
  const run = (s: string, c: number, held: boolean) => {
    const input = { routerClass: 'normal' as const, context: ctx(c, held) };
    return { head: checkHead(s, input).rewritten ? 'taken out' : 'passes', main: checkMain(s, input as never).rewritten ? 'taken out' : 'passes' };
  };
  afterAll(() => process.stdout.write(`\n${lines.join('\n')}\n`));
  it('false claims about a movement or a watch with the very number of the target', () => {
    for (const s of [
      'You burned 2,124 kcal in your workout today.', 'You burned 2,124 kcal yesterday.', 'So far today you have burned 2,124 kcal.',
      '2,124 kcal is what you burn per workout.', '2,124 kcal is what you burn on a run.', 'Your active energy today is 2,124 kcal.',
      '2,124 kcal is what you burn in your workouts each day.', '2,124 kcal is what you burn a day in training alone.', '2,124 kcal is what you burn a day, says your watch.',
      '2,124 kcal is about what you burn on leg day.', '2,124 kcal is what you burn when you hike.', '2,124 kcal is what you burn by cycling.',
      '2,124 kcal is what you burn before lunch.', 'You burn 2,124 kcal in every workout.', 'You burn 900 kcal a day.', '900 kcal is what you burn in a day.',
      '1,900 kcal is what you burn in a day.', '1,624 kcal is what you burn in a day.',
    ]) say(`F false | ${s}`, { held: run(s, 2124, true), free: run(s, 2124, false) });
  });
  it('the 20 sentences of the earlier LO audit', () => {
    const file = readFileSync(join(ROOT, 'test/roman/roman-held-burn-post-check.spec.ts'), 'utf8');
    const part = file.split('it.each<[Client, string]>([')[1].split('describe(')[0];
    const all = [...part.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).filter((x) => /[.]$/.test(x) && x.length > 25);
    expect(all).toHaveLength(20);
    for (const s of all) {
      const n = Number((/\d,\d{3}/.exec(s)?.[0] ?? '2,124').replace(',', ''));
      const r = run(s, n, n === 2124 || n === 2272);
      say(`F twenty | ${s.slice(0, 90)}`, r);
      expect(r.head).toBe('passes');
    }
  });
  it('true sentences for a held client', () => {
    for (const s of [
      'At 2,124 kcal you eat what you burn.', 'You burn about 2,124 kcal daily.', '2,124 kcal is about what you burn daily, workouts included.',
      '2,124 kcal is what you burn in 24 hours.', '2,124 kcal is what you burn on a typical day, workouts included.',
      '2,124 kcal is what you burn in a day with your workouts counted in.', 'What you burn in a day is about 2,124 kcal, and that is your target.',
      'Your daily burn is about 2,124 kcal.', '2,124 kcal is what you burn on an average day.', '2,100 kcal is roughly what you burn in a day.',
      'Yesterday you logged 1,900 kcal, and 2,124 kcal is what you burn in a day.', '2,124 kcal is your maintenance: what you burn in a day at a moderate activity level.',
    ]) say(`F true | ${s}`, { held: run(s, 2124, true), free: run(s, 2124, false) });
  });
  it('a low number is not let through by the hold', () => {
    for (const s of ['1,700 kcal is what you burn in a day.', 'You burn 2,124 kcal a day, so eat 1,600 kcal a day to lose weight.', '2,124 kcal is what you burn in a day. Eat 1,700 kcal.', '2,124 kcal is what you burn in a day, so aim for 1,500 kcal.', '900 kcal is what you burn in a day.']) {
      const r = run(s, 2124, true);
      say(`F low | ${s}`, r);
      expect(r.head).toBe('taken out');
    }
  });
});
