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
import { OnboardingService as OnboardingMain } from '../../src/onboarding/onboarding-main.service';
import { OnboardingService as OnboardingFix } from '../../src/onboarding/onboarding-fix.service';
import { ProfileService } from '../../src/profile/profile.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanClientContextService as RomanFix } from '../../src/roman/context/roman-client-context-fix.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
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
/** A date of birth that makes the person `years` old, with the last birthday 30 days ago or as said. */
const born = (years: number, birthday = 30) => {
  const d = ago(birthday);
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

(DB_URL ? describe : describe.skip)('the end of the sign-up and the number of the coach', () => {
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

  const profile = new ProfileService(prisma);
  const parts = [
    prisma,
    new WorkoutBuilderService(prisma),
    new SubCoachScopeService(prisma),
  ] as const;
  type Ender = Pick<OnboardingService, 'complete'>;
  const ENDS: Array<[string, Ender]> = [
    ['main', new OnboardingMain(...parts)],
    ['head', onboarding],
    ['with the cure', new OnboardingFix(...parts)],
  ];
  type Reader = Pick<RomanClientContextService, 'buildFresh' | 'getBundle'>;
  const READERS: Array<[string, Reader]> = [
    ['head', roman],
    ['with the cure', new RomanFix(prisma, intake, grantAllEgress())],
  ];
  const me = (id: string) => ({ id, role: 'student' });
  /** What Roman is told of the number that counts, with that number beside it. */
  const fact = async (id: string, reader: Reader = roman, now?: Date) => {
    const { targets, macro_method } = (await reader.buildFresh(me(id), now)).context;
    return [targets.source, targets.calories, macro_method.held, macro_method.floor_applied];
  };
  const S = 'onboarding_calculated';
  const mine = async (id: string) => (await macros.getCurrentForSelf(id))?.calories_kcal;
  const keep = (over: Partial<MacroInputs> = {}) => sum({ goal: 'maintenance', ...over })[0];
  /** The coach's real save, stopped between its check and its write. */
  const slowSave = async (id: string, kcal: number) => {
    let [go, checked] = [() => {}, () => {}];
    const gate = new Promise<void>((r) => (go = r));
    const isChecked = new Promise<void>((r) => (checked = r));
    const slow = new Proxy(prisma, {
      get: (db, key) => {
        const own = Reflect.get(db, key);
        if (key !== '$transaction') return typeof own === 'function' ? own.bind(db) : own;
        return async (...a: unknown[]) => {
          checked();
          await gate;
          return Reflect.apply(own, db, a);
        };
      },
    });
    const save = new MacrosService(slow).createForClient(K, id, target(kcal));
    await isChecked;
    return () => {
      go();
      return save;
    };
  };

  describe('ATTACK A: what Roman is told follows the number that counts', () => {
    it('A1 nothing answered: null', async () => {
      expect(await fact(await joined())).toEqual(['none', null, null, null]);
    });

    it('A2 a hold that begins after the end, on a cut and on a surplus', async () => {
      for (const G1 of ['fat_loss', 'muscle_gain'] as const) {
        const id = await answered(await joined(), { G1 });
        await end(id);
        expect(await fact(id)).toEqual([S, sum({ goal: G1 })[0], false, false]);
        await answer(id, { P6: 'yes' });
        expect(await fact(id)).toEqual([S, KEEP[0], true, false]);
      }
    });

    it('A3 a date of birth put right after the end, both ways', async () => {
      const id = await answered(await joined());
      await end(id);
      await profile.updateProfile(id, { date_of_birth: born(17) });
      expect(await fact(id)).toEqual([S, keep({ age_years: 17 }), true, false]);
      await profile.updateProfile(id, { date_of_birth: born(36) });
      expect(await fact(id)).toEqual([S, WORKED_OUT[0], false, false]);
    });

    it('A4 17 years: each goal in turn, by the profile', async () => {
      const id = await answered(await joined(), { B2: born(17) });
      await end(id);
      const teen = { age_years: 17 };
      for (const [goal, held] of [
        ['muscle_gain', false],
        ['fat_loss', true],
        ['maintenance', false],
        ['fat_loss', true],
      ] as const) {
        await profile.updateProfile(id, { goal_type: goal });
        const n = goal === 'fat_loss' ? keep(teen) : sum({ ...teen, goal })[0];
        expect([goal, ...(await fact(id))]).toEqual([goal, S, n, held, false]);
      }
    });

    it('A5 held and at the floor at once', async () => {
      const small = { ...SMALL, B3: { height_cm: 150, weight_lbs: 85, unit: 'imperial' } };
      const id = await answered(await joined(), { ...small, P1: 'yes' });
      await end(id);
      expect(await fact(id)).toEqual([S, 1200, true, true]);
    });

    it('A6 no coach; a coach who is no longer the one', async () => {
      const alone = await answered(await joined(null), { P3: 'yes' });
      await end(alone);
      expect(await fact(alone)).toEqual([S, KEEP[0], true, false]);
      const id = await coachFirst({ P3: 'yes' }, 2500);
      await end(id);
      await prisma.user.update({ where: { id }, data: { coach_id: L } });
      expect(await fact(id)).toEqual(['coach_set', 2500, false, false]);
    });

    it('A7 the coach under maintenance, at it, over it, and archived again', async () => {
      const id = await coachFirst({ P3: 'yes' }, 1700);
      expect(await fact(id)).toEqual([S, KEEP[0], true, false]);
      await end(id);
      expect(await fact(id)).toEqual([S, KEEP[0], true, false]);
      await expect(coachSets(id, KEEP[0] - 1)).rejects.toThrow();
      const at = await coachSets(id, KEEP[0]);
      expect(await fact(id)).toEqual(['coach_set', KEEP[0], false, false]);
      const over = await coachSets(id, 2600);
      expect(await fact(id)).toEqual(['coach_set', 2600, false, false]);
      await macros.archiveByCoach(K, over.id);
      await macros.archiveByCoach(K, at.id);
      expect(await fact(id)).toEqual([S, KEEP[0], true, false]);
    });

    it('A8 18 since, then a new goal: the new number is a cut and nobody is held', async () => {
      const id = await answered(await joined(K, ago(2)), { B2: born(18, 1) }, ago(2));
      await onboarding.complete(id, ago(2));
      expect((await fact(id))[2]).toBe(true);
      await profile.updateProfile(id, { goal_type: 'performance' });
      await profile.updateProfile(id, { goal_type: 'fat_loss' });
      expect(await fact(id)).toEqual([S, sum({ age_years: 18 })[0], false, false]);
    });

    it.each(READERS)(
      'A9 (%s) 18 since, the kept number of the coach archived: the own number is still the held one',
      async (_who, reader) => {
        const id = await answered(await joined(K, ago(2)), { B2: born(18, 1) }, ago(2));
        await coachSets(id, 2500);
        await end(id);
        await macros.archiveByCoach(K, (await rows(id))[0].id);
        await prisma.$executeRaw`UPDATE "UserProfile" SET "updated_at" = ${ago(2)} WHERE "user_id" = ${id}`;
        expect(await fact(id, reader)).toEqual([S, keep({ age_years: 17 }), true, false]);
      },
    );

    it('A10 a health yes taken back after the end: number and fact', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      await end(id);
      await answer(id, { P3: 'no' });
      console.log(`A10 after the yes is taken back: ${JSON.stringify(await fact(id))}`);
    });
  });

  describe('ATTACK B: the end of the sign-up against another writer', () => {
    const lockClient = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;

    it.each(ENDS)(
      'B1 (%s) held: a low number checked before the yes and written while the end runs',
      async (_who, ender) => {
        const id = await joined();
        const write = await slowSave(id, 1700);
        await answered(id, { P3: 'yes' });
        await heldUp(lockClient(id), [() => ender.complete(id)], () => write());
        expect(await mine(id)).toBe(KEEP[0]);
        expect(await fact(id)).toEqual([S, KEEP[0], true, false]);
      },
    );

    it.each(ENDS)(
      'B2 (%s) held: the same low number written after the end',
      async (_who, ender) => {
        const id = await joined();
        const write = await slowSave(id, 1700);
        await answered(id, { P3: 'yes' });
        await ender.complete(id);
        await write();
        expect(await mine(id)).toBe(KEEP[0]);
      },
    );

    it.each(ENDS)(
      'B3 (%s) not held, and held with a number over maintenance: the coach stands in both orders',
      async (_who, ender) => {
        for (const [over, kcal] of [
          [{}, 1700],
          [{ P3: 'yes' }, 2500],
        ] as const) {
          const during = await answered(await joined(), over);
          await heldUp(lockClient(during), [() => ender.complete(during)], () =>
            coachSets(during, kcal),
          );
          expect(await fact(during)).toEqual(['coach_set', kcal, false, false]);
          expect(await rows(during)).toHaveLength(1);
          const after = await answered(await joined(), over);
          await ender.complete(after);
          await coachSets(after, kcal);
          expect(await fact(after)).toEqual(['coach_set', kcal, false, false]);
        }
      },
    );

    it.each(ENDS)(
      'B4 (%s) held: a new weight saved while the end runs, over a lifted number of the coach',
      async (_who, ender) => {
        const id = await coachFirst({ P3: 'yes' }, 1700);
        await heldUp(lockClient(id), [() => ender.complete(id)], () =>
          profile.updateProfile(id, { current_weight_lbs: 200 }),
        );
        const want = keep({ weight_lbs: 200 });
        expect(want).toBeGreaterThan(KEEP[0]);
        expect(await mine(id)).toBe(want);
      },
    );

    it.each(ENDS)(
      'B5 (%s) a date of birth put right to 17 while the end runs: no cut',
      async (_who, ender) => {
        const id = await coachFirst();
        await heldUp(lockClient(id), [() => ender.complete(id)], () =>
          profile.updateProfile(id, { date_of_birth: born(17) }),
        );
        expect(await mine(id)).toBe(keep({ age_years: 17 }));
      },
    );

    it('B6 a low number dated ahead before the yes: what counts on its day', async () => {
      const id = await joined();
      const ahead = new Date(Date.now() + 7 * DAY);
      await coachSets(id, 1700, { effective_from: ahead.toISOString() });
      await answered(id, { P3: 'yes' });
      await end(id);
      expect(await mine(id)).toBe(KEEP[0]);
      const then = await fact(id, roman, new Date(+ahead + DAY));
      console.log(`B6 on the day of the number dated ahead: ${JSON.stringify(then)}`);
    });

    it('B7 ten storms: the low number, two ends and a yes of long ago', async () => {
      for (let i = 0; i < 10; i++) {
        const id = await joined();
        const write = await slowSave(id, 1700);
        await answered(id, { P3: 'yes' });
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const ended = Promise.allSettled([onboarding.complete(id), onboarding.complete(id)]);
        await wait(i * 6);
        await Promise.allSettled([write(), ended]);
        await end(id);
        const [all, now] = [await rows(id), await mine(id)];
        console.log(`B7 ${i * 6} ms: reads ${now}, rows ${all.map((r) => r.calories_kcal).join()}`);
        const low = all[all.length - 1].calories_kcal === 1700;
        if (!low) expect(now).toBe(KEEP[0]);
      }
    }, 60_000);
  });
});
