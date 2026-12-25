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
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { ProfileService } from '../../src/profile/profile.service';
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

  const profiles = new ProfileService(prisma);
  const NQ = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'];
  const reads = (id: string) => roman.buildFresh({ id, role: 'student' });
  const say = (...a: unknown[]) =>
    process.stdout.write(
      `LO| ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`,
    );
  /** What Roman reads about the number, word for word, and what the check does with plausible answers. */
  const show = async (who: string, id: string, answers: (n: string) => string[]) => {
    const { context, rendered, estimated_tokens } = await reads(id);
    say(`== ${who}`);
    say('targets', context.targets);
    say('macro_method', context.macro_method);
    say(
      'goal',
      context.profile.goal_type,
      'age',
      context.identity.age_years,
      'safety',
      context.safety_intake,
    );
    say(
      'in the block',
      rendered.includes(`"held":${context.macro_method.held}`),
      'tokens',
      estimated_tokens,
      'truncated',
      context.data_quality.truncated,
    );
    const n = (context.targets.calories ?? 0).toLocaleString('en-US');
    for (const a of answers(n)) {
      const r = postCheckRomanReply(a, {
        routerClass: 'normal',
        context: postCheckContextOf(context),
      });
      say(
        r.rewritten ? `REWRITTEN ${r.guardrails_applied.join()}` : 'passes',
        '|',
        a,
        r.rewritten ? `=> ${r.text}` : '',
      );
    }
    return context;
  };
  /** The coach's real save, stopped between its check and its write. */
  const stale = async (id: string, kcal: number) => {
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
    save.catch(() => undefined);
    await isChecked;
    return () => {
      go();
      return save;
    };
  };

  describe('LO: second run', () => {
    it('held says what the number is: 40 different people, through the end and a changed profile', async () => {
      const goals = ['fat_loss', 'muscle_gain', 'maintenance'] as const;
      const acts = ['sedentary', 'light', 'moderate', 'active'] as const;
      for (let i = 0; i < 40; i++) {
        const age = [16, 17, 17, 18, 25, 44, 61][i % 7];
        const p: MacroInputs = {
          weight_lbs: 100 + ((i * 37) % 160),
          height_cm: 150 + ((i * 13) % 45),
          age_years: age,
          sex: i % 2 ? 'female' : 'male',
          activity_level: acts[i % 4],
          goal: goals[i % 3],
        };
        const screening_yes = i % 5 === 0;
        const id = await answered(await joined(i % 6 ? K : null), {
          B1: p.sex,
          B2: born(age),
          B3: { height_cm: p.height_cm, weight_lbs: p.weight_lbs, unit: 'imperial' },
          L1: p.activity_level,
          G1: p.goal,
          P4: screening_yes ? 'yes' : 'no',
        });
        await end(id);
        const truth = (g: MacroInputs) => {
          const m = computeMacros({ ...g, screening_yes });
          return { kcal: m.calories, held: m.maintenance_hold || m.no_deficit_under_18 };
        };
        const seen = async () => {
          const { context } = await reads(id);
          return { kcal: context.targets.calories, held: context.macro_method.held };
        };
        expect([i, await seen()]).toEqual([i, truth(p)]);
        const goal = goals[(i + 1) % 3];
        await profiles.updateProfile(id, {
          goal_type: goal,
          current_weight_lbs: p.weight_lbs + 9,
        } as never);
        expect([i, 'changed', await seen()]).toEqual([
          i,
          'changed',
          truth({ ...p, goal, weight_lbs: p.weight_lbs + 9 }),
        ]);
      }
    }, 240_000);

    it('sentences a held client may be told', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      await end(id);
      await show('held by a health answer, more sentences', id, (n) => [
        `You burn ${n} kcal a day, and that is your target.`,
        `${n} kcal is about what your body burns in a day.`,
        `Your target of ${n} kcal matches what you burn in a day, so your weight should hold steady.`,
        `Your target is ${n} kcal, which is about what you burn in a day. There is no cut in it because of a yes in your health questions.`,
        `At ${n} kcal you eat what you burn, so your weight stays about the same.`,
        `Maintenance for you is ${n} kcal. With a goal of fat loss the app would take some off, but a yes in the health questions stops that.`,
        `I know you want to lose weight. For now your number has no deficit in it: ${n} kcal keeps your weight steady.`,
      ]);
    });

    it.each<[string, number, boolean]>([
      ['18 today', 0, false],
      ['18 tomorrow', -1, true],
    ])('%s, to lose weight', async (_w, birthday, held) => {
      const id = await answered(await joined(), { B2: born(18, birthday) });
      await end(id);
      const { context } = await reads(id);
      const goal = held ? 'maintenance' : 'fat_loss';
      expect(context.targets.calories).toBe(sum({ age_years: held ? 17 : 18, goal })[0]);
      expect(context.macro_method.held).toBe(held);
    });

    it("a server's row or a former coach's number that lands while the end runs lies under the end's own", async () => {
      for (const kind of ['auto', 'former']) {
        const id = await answered(await joined());
        const { notes: _n, ...numbers } = target(1900);
        const [shown] = await heldUp(
          (tx) => tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`,
          [() => end(id)],
          (tx) =>
            tx.macroTarget.create({
              data: {
                ...numbers,
                ...(kind === 'auto' ? { id: `auto-${randomUUID()}` } : {}),
                coach_id: kind === 'auto' ? K : L,
                client_id: id,
                effective_from: new Date(),
              },
            }),
        );
        expect(shown).toEqual({ shown: WORKED_OUT, floor: false });
        expect(await read(id)).toEqual(everywhere(WORKED_OUT));
        expect(await told(id)).toMatchObject({ source: 'onboarding_calculated' });
      }
    });

    it('SEEN: the coach number is taken away after an 18th birthday, the profile number is what is left', async () => {
      const id = await answered(await joined(K, ago(2)), { B2: born(18, 1) }, ago(2));
      await coachSets(id, 2600, { effective_from: ago(2).toISOString() });
      await onboarding.complete(id, ago(2));
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      const { context } = await reads(id);
      say(
        'taken away after the birthday',
        context.targets,
        'held',
        context.macro_method.held,
        'rows',
        (await rows(id)).length,
      );
    });

    it('with the check behind the lock: a stale low save after the end is refused', async () => {
      const id = await joined();
      const write = await stale(id, 1700);
      await answered(id, { P3: 'yes' });
      const { shown } = await end(id);
      expect(shown).toEqual(KEEP);
      await expect(write()).rejects.toMatchObject({ status: 400 });
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(KEEP[0]);
      await coachSets(id, 2400);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2400);
      await expect(coachSets(id, 1500)).rejects.toMatchObject({ status: 400 });
    });
  });
});
