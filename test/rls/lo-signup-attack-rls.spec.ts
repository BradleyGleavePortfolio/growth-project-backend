/**
 * SIGNUP-KEEPS-COACH-BE: a coach sets a client's number while the sign-up questions are still
 * open. When the client ends the consultation, that number is what every page goes on naming. The
 * real services on the replayed migration chain: join, the coach's save, the last answers, the
 * end, and then each reader is asked, the client's, Roman's and the coach's.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay, as the API's own connection.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import { CopilotService } from '../../src/copilot/copilot.service';
import { LogService } from '../../src/log/log.service';
import { computeMacros, type MacroInputs } from '../../src/macros/macro-calculator';
import { CoachMacrosController } from '../../src/macros/macros.controller';
import { MacrosService } from '../../src/macros/macros.service';
import {
  CONSULT_CONSENT_V20,
  consultConsentTextSha256,
} from '../../src/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src/onboarding/consultation-answers';
import { parseFixture } from '../../src/onboarding/consultation-programs';
import { OnboardingService } from '../../src/onboarding/onboarding.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { ProfileService } from '../../src/profile/profile.service';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('signup-keeps-coach-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const ROOT = join(__dirname, '../..');
const DAY = 86_400_000;
const pooled = (url: string) => `${url}${url.includes('?') ? '&' : '?'}connection_limit=12`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const ago = (days: number) => new Date(Date.now() - days * DAY);
/** A date of birth that makes the person `years` old, with the last birthday 30 days ago. */
const born = (years: number) => {
  const d = ago(30);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return day(d);
};

type Four = [kcal: number, protein: number, carbs: number, fat: number];
type Row = { calories_kcal: number; protein_g: number; carbs_g: number; fats_g: number };
const four = (t: Row): Four => [t.calories_kcal, t.protein_g, t.carbs_g, t.fats_g];
const target = (kcal: number, over: object = {}) => ({
  calories_kcal: kcal,
  protein_g: 140,
  carbs_g: 180,
  fats_g: 60,
  notes: 'Eggs at breakfast.',
  ...over,
});
const COACHED: Four = [2222, 140, 180, 60];

/** A woman of 150 lb, 165 cm and 36 years: the one calculator's numbers. */
const PERSON: MacroInputs = {
  weight_lbs: 150,
  height_cm: 165,
  age_years: 36,
  sex: 'female',
  activity_level: 'moderate',
  goal: 'fat_loss',
};
const sum = (over: Partial<MacroInputs> = {}): Four => {
  const m = computeMacros({ ...PERSON, ...over });
  return [m.calories, m.protein_g, m.carbs_g, m.fat_g];
};
const WORKED_OUT = sum();
const KEEP = sum({ goal: 'maintenance' });
/** Answers whose own number is the calorie floor, 1,200. */
const SMALL = {
  B2: born(45),
  B3: { height_cm: 150, weight_lbs: 100, unit: 'imperial' },
  L1: 'sedentary',
};
const NO = Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no']));
const ANSWERS = {
  G1: 'fat_loss',
  B1: 'female',
  B2: born(36),
  B3: { height_cm: 165, weight_lbs: 150, unit: 'imperial' },
  L1: 'moderate',
  T1: 'beginner',
  T3: 'no',
  S1: '3',
  S3: 'gym',
  N1: 'none',
  N2: ['nothing'],
  ...NO,
};

(DB_URL ? describe : describe.skip)('LO attack: the end of the sign-up', () => {
  const prisma = new PrismaService({ datasources: { db: { url: pooled(DB_URL) } } });
  const onboarding = new OnboardingService(
    prisma,
    new WorkoutBuilderService(prisma),
    new SubCoachScopeService(prisma),
  );
  const macros = new MacrosService(prisma);
  const coachPage = new CoachMacrosController(macros);
  const none = fakeOf<never>({});
  const log = new LogService(prisma, none, none, none, none);
  const copilot = new CopilotService(prisma, grantAllEgress());
  const intake = new RomanConsultationIntakeSource(prisma);
  const roman = new RomanClientContextService(prisma, intake, grantAllEgress());
  const assistant = new ClientContextService(prisma);
  const suggestions = new ClientPathChangeMaterializer(prisma, grantAllEgress(), macros);
  const [K, L] = [randomUUID(), randomUUID()];

  const user = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    const data = { id, supabase_id: id, email: `keep-${id}`, name: 'Live person', role, coach_id };
    await prisma.user.create({ data });
    return id;
  };
  const answer = (id: string, answers: Record<string, unknown>, now?: Date) =>
    onboarding.saveConsultation(id, { version: CONSULTATION_VERSION, answers }, now);
  /** A client who has joined and agreed; the questions are still open. */
  const joined = async (coach: string | null = K, now = new Date()) => {
    const id = await user('student', coach);
    const copy_version = CONSULT_CONSENT_V20;
    const text_sha256 = consultConsentTextSha256(copy_version);
    const agreed = { agreed: true, agreed_at: now.toISOString(), plan_renewal_offers: false };
    await answer(id, { P0: { ...agreed, copy_version, text_sha256 } }, now);
    return id;
  };
  const answered = async (id: string, over: Record<string, unknown> = {}, now = new Date()) => {
    await answer(id, { ...ANSWERS, C1: day(new Date()), ...over }, now);
    return id;
  };
  const coachSets = (id: string, kcal = 2222, over: object = {}) =>
    macros.createForClient(K, id, target(kcal, over));
  /** The coach sets the number at once; the client answers the rest later. */
  const coachFirst = async (over: Record<string, unknown> = {}, kcal = 2222) => {
    const id = await joined();
    await coachSets(id, kcal);
    return answered(id, over);
  };
  const end = async (id: string) => {
    const { macros: m } = await onboarding.complete(id);
    return { shown: [m.calories, m.protein_g, m.carbs_g, m.fat_g], floor: m.floor_applied };
  };
  const rows = (id: string) =>
    prisma.macroTarget.findMany({ where: { client_id: id }, orderBy: { effective_from: 'asc' } });
  const told = async (id: string) =>
    (await roman.buildFresh({ id, role: 'student' })).context.targets;

  /** Each place that names the daily number, asked now. */
  const read = async (id: string, coach: string | null = K) => {
    const mine = await macros.getCurrentForSelf(id);
    const today = (await log.getDaily(id, day(new Date()))).macro_targets;
    const says = await told(id);
    const ai = (await assistant.build(id)).prescribed;
    const req = fakeOf<Parameters<CoachMacrosController['current']>[0]>({ user: { id: coach } });
    const theirs = coach ? await coachPage.current(req, id) : null;
    return {
      'Home, Food, Macros and the meal plan': mine && four(mine),
      "the day's log": [today.calories, today.protein_g, today.carbs_g, today.fat_g],
      Roman: [says.calories, says.protein_g, says.carbs_g, says.fat_g],
      "the coach's assistant": [ai.calories, ai.protein_g, ai.carbs_g, ai.fat_g],
      "Roman's week": (await copilot.week(id)).target?.kcal ?? null,
      "the coach's page": theirs && four(theirs),
    };
  };
  const everywhere = (n: Four, coach: string | null = K) => ({
    'Home, Food, Macros and the meal plan': n,
    "the day's log": n,
    Roman: n,
    "the coach's assistant": n,
    "Roman's week": n[0],
    "the coach's page": coach ? n : null,
  });

  /** Runs `work` while another transaction holds a row; ends that one once each of them waits. */
  const heldUp = async (
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    work: Array<() => Promise<unknown>>,
    last?: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ) => {
    let [release, held] = [() => {}, () => {}];
    const released = new Promise<void>((r) => (release = r));
    const holding = new Promise<void>((r) => (held = r));
    const blocker = prisma.$transaction(
      async (tx) => {
        await hold(tx);
        held();
        await released;
        await last?.(tx);
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    await holding;
    const running: Array<Promise<unknown>> = [];
    for (const start of work) {
      running.push(start());
      const until = Date.now() + 20_000;
      for (;;) {
        const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n"
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (n >= running.length) break;
        if (Date.now() > until) throw new Error('nobody waited');
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await blocker;
    return Promise.all(running);
  };

  beforeAll(async () => {
    await user('coach', null, K);
    await user('coach', null, L);
    // The house programs, as the seed script stores them: the consultation ends with one.
    const only = (dir: string, name: RegExp) =>
      join(ROOT, dir, readdirSync(join(ROOT, dir)).filter((f) => name.test(f))[0]);
    const raw = readFileSync(only('seed', /-programs\.v1\.json$/), 'utf8');
    await prisma.exerciseCatalogItem.createMany({
      data: parseFixture(raw).exercise_slugs.map((slug) => ({
        slug,
        name: slug,
        category: 'strength',
        primary_muscle: 'full body',
      })),
      skipDuplicates: true,
    });
    const seed: { seedConsultationPrograms: (...a: unknown[]) => Promise<unknown> } = await import(
      only('scripts', /^seed-.*-programs\.ts$/)
    );
    const how = { env: {}, coachId: K, allMembersName: 'All members', dryRun: false, house: true };
    await seed.seedConsultationPrograms(prisma, raw, how);
  }, 120_000);
  afterAll(() => prisma.$disconnect());


  const profiles = new ProfileService(prisma);
  const say = async (id: string) => {
    const { context } = await roman.buildFresh({ id, role: 'student' });
    const r = postCheckRomanReply('Your daily target is 3,900 kcal.', {
      context,
      routerClass: 'none',
    } as unknown as Parameters<typeof postCheckRomanReply>[1]);
    return JSON.stringify(r);
  };
  const log1 = (k: string, v: unknown) => console.log(`LOATTACK ${k} ${JSON.stringify(v)}`);

  it('A chapter by chapter, the coach in the middle, then a new goal after the end', async () => {
    const id = await joined();
    await answer(id, { G1: 'fat_loss', B1: 'female' });
    await answer(id, { B2: born(36), B3: ANSWERS.B3 });
    await coachSets(id);
    for (const k of ['L1', 'T1', 'T3', 'S1', 'S3', 'N1', 'N2', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'])
      await answer(id, { [k]: (ANSWERS as Record<string, unknown>)[k] });
    await answer(id, { C1: day(new Date()) });
    expect(await read(id)).toEqual(everywhere(COACHED));
    expect(await end(id)).toEqual({ shown: COACHED, floor: false });
    await profiles.updateProfile(id, { goal_type: 'muscle_gain' } as never);
    await profiles.updateProfile(id, { current_weight_lbs: 171 } as never);
    expect(await read(id)).toEqual(everywhere(COACHED));
    await answer(id, { G1: 'maintenance' });
    expect(await read(id)).toEqual(everywhere(COACHED));
    expect(await rows(id)).toHaveLength(1);
  });

  it('B two numbers of the coach, a third dated ahead: the newest live one', async () => {
    const id = await joined();
    await coachSets(id, 2222);
    await coachSets(id, 2050);
    const ahead = new Date(Date.now() + 5 * DAY);
    await coachSets(id, 1990, { effective_from: ahead.toISOString() });
    await answered(id);
    expect((await end(id)).shown[0]).toBe(2050);
    expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2050);
    expect((await copilot.week(id, new Date(+ahead + DAY))).target?.kcal).toBe(1990);
    expect(await rows(id)).toHaveLength(3);
  });

  it('C a held client: the save lifts, the coach then sets over maintenance: the end keeps it', async () => {
    const id = await joined();
    await coachSets(id, 1700);
    await answered(id, { P3: 'yes' });
    await expect(coachSets(id, 1700)).rejects.toThrow(/2,124|below/);
    await coachSets(id, 2300);
    expect((await end(id)).shown).toEqual([2300, 140, 180, 60]);
    expect(await read(id)).toEqual(everywhere([2300, 140, 180, 60]));
  });

  it('D after the end a yes in the health questions still lifts a low number', async () => {
    const id = await coachFirst({}, 1500);
    expect((await end(id)).shown[0]).toBe(1500);
    await answer(id, { P3: 'yes' });
    expect(await read(id)).toEqual(everywhere(KEEP));
    expect(await told(id)).toMatchObject({ source: 'onboarding_calculated', notes: null });
  });

  it('E a yes by mistake, taken back before the end (as on main, observed)', async () => {
    const id = await coachFirst({ P3: 'yes' }, 1700);
    const held = (await macros.getCurrentForSelf(id))?.calories_kcal;
    await answer(id, { P3: 'no' });
    const back = (await macros.getCurrentForSelf(id))?.calories_kcal;
    const shown = (await end(id)).shown[0];
    log1('E', { coach: 1700, held, back, shown });
  });

  it('F a low number of the coach that lands between the start of the end and its lock (observed)', async () => {
    const id = await joined();
    await answered(id, { P3: 'yes' });
    const [shown] = await heldUp(
      async (tx) => tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`,
      [() => end(id)],
      (tx) =>
        tx.macroTarget.create({
          data: { ...target(1700), coach_id: K, client_id: id, effective_from: new Date() },
        }),
    );
    log1('F', { shown, reads: (await macros.getCurrentForSelf(id))?.calories_kcal, keep: KEEP[0] });
  });

  it('G what Roman says about who set it', async () => {
    const kept = await coachFirst();
    await end(kept);
    const own = await answered(await joined());
    await end(own);
    const [a, b] = [await say(kept), await say(own)];
    log1('G', { a, b });
    expect(a).toContain('2,222');
    expect(a).toMatch(/Live set|[Cc]oach set/);
    expect(b).toContain('the app calculated');
    expect(b).not.toMatch(/Live set|[Cc]oach set/);
  });

  it('H the coach, the end and a profile save at once, twenty times: the coach number stands, no error', async () => {
    const bad: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await answered(await joined());
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const all = await Promise.allSettled([
        wait((i * 7) % 40).then(() => coachSets(id)),
        wait((i * 13) % 30).then(() => end(id)),
        wait((i * 5) % 50).then(() => profiles.updateProfile(id, { current_weight_lbs: 149 + i } as never)),
        wait((i * 5) % 50).then(() => end(id).catch((e: { getStatus?: () => number }) => {
          if (e.getStatus?.() !== 409) throw e;
        })),
      ]);
      for (const [n, r] of all.entries())
        if (r.status === 'rejected' && (r.reason as { getStatus?: () => number }).getStatus?.() !== 409)
          bad.push([i, n, String(r.reason).slice(0, 200)]);
      const now = await read(id);
      if (JSON.stringify(now) !== JSON.stringify(everywhere(COACHED))) bad.push([i, 'read', now]);
      await end(id);
    }
    expect(bad).toEqual([]);
  }, 240_000);

  it('I the coach takes the number away while the end runs: the client has a number', async () => {
    const id = await coachFirst();
    const row = (await rows(id))[0].id;
    await Promise.all([end(id), macros.archiveByCoach(K, row)]);
    const n = (await macros.getCurrentForSelf(id))?.calories_kcal;
    expect(n).toBe(WORKED_OUT[0]);
  });

  it('J the first week of two numbers: the coach number, and the display of the week', async () => {
    const id = await coachFirst({ N4: 'never' });
    const r = await onboarding.complete(id);
    log1('J', { m: r.macros, mode: r.macro_display_mode });
    expect(r.macros).toMatchObject({ calories: 2222, protein_g: 140, carbs_g: 180, fat_g: 60 });
    expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2222);
  });

  it('K the number changed by the coach after the end: every page, and the stored answer (observed)', async () => {
    const id = await coachFirst();
    await end(id);
    await coachSets(id, 1999);
    expect(await read(id)).toEqual(everywhere([1999, 140, 180, 60]));
    log1('K', { replay: (await end(id)).shown[0] });
  });

  it('L what the profile-only assistant context names (observed)', async () => {
    const id = await coachFirst();
    await end(id);
    const p = await prisma.userProfile.findUnique({ where: { user_id: id } });
    log1('L', { profile: p?.macro_target_calories, live: 2222 });
  });
});
