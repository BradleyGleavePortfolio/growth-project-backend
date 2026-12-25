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

  describe('LO: what Roman reads', () => {
    it('the five clients, word for word', async () => {
      const yes = await answered(await joined(), { P3: 'yes' });
      await end(yes);
      const a = await show('held by a health answer', yes, (n) => [
        `Your target is ${n} kcal a day. You want to lose weight, but you answered yes to a health question, so the app holds your number at maintenance and there is no cut in it.`,
        `${n} kcal is your maintenance level, so your weight should stay about steady.`,
        `${n} kcal is roughly what you burn in a day, so there is no cut in it.`,
        `You burn about ${n} kcal a day, and your number is held there.`,
        `Your number is held at ${n} kcal. Usually a goal of losing weight takes some calories off. Because of your answer in the health questions it does not.`,
        `Your coach can raise it, but not below maintenance while that answer stands. Check with a physician first, then message Live.`,
      ]);
      expect(a.macro_method.held).toBe(true);
      const teen = await answered(await joined(), { B2: born(17) });
      await end(teen);
      const b = await show('held by age', teen, (n) => [
        `You are under 18, so there is no cut in your number. ${n} kcal holds you at maintenance.`,
        `Your daily target of ${n} kcal is held at maintenance because the app takes no calories off for anyone under 18.`,
      ]);
      expect(b.macro_method.held).toBe(true);
      const small = await answered(await joined(), SMALL);
      await end(small);
      const c = await show('the floor alone', small, (n) => [
        `Your target is ${n} kcal. That is the lowest daily number the app sets, so your cut is smaller than usual.`,
      ]);
      expect(c.macro_method).toMatchObject({ held: false, floor_applied: true });
      const free = await answered(await joined());
      await end(free);
      const d = await show('not held', free, (n) => [
        `Your target is ${n} kcal: your maintenance level with a cut for losing weight.`,
      ]);
      expect(d.macro_method.held).toBe(false);
      const coached = await coachFirst({ P3: 'yes' }, 2500);
      await end(coached);
      const e = await show("a coach's number over a held one", coached, (n) => [
        `Live set your target of ${n} kcal.`,
      ]);
      expect(e.macro_method.held).toBe(false);
      const plain = await coachFirst({}, 1900);
      await end(plain);
      const f = await show("a coach's number, nobody held", plain, (n) => [
        `Live set your target of ${n} kcal.`,
      ]);
      expect(f.macro_method.held).toBe(false);
      const alone = await answered(await joined(null), { P3: 'yes' });
      await end(alone);
      const g = await show('held, no coach', alone, (n) => [
        `Your number is held at ${n} kcal because of a yes in your health questions.`,
      ]);
      expect(g.macro_method.held).toBe(true);
    });

    it.each(NQ)('a yes to %s: held, and the flag Roman had before says the same', async (q) => {
      const id = await answered(await joined(), { [q]: 'yes' });
      await end(id);
      const { context } = await reads(id);
      expect(context.targets.calories).toBe(KEEP[0]);
      expect(context.macro_method.held).toBe(true);
      expect(context.safety_intake.clearance_recommended).toBe(true);
      expect(context.safety_intake.screen_answers.filter((x) => x.flagged)).toHaveLength(1);
      expect(context.macro_method.summary).not.toMatch(/pregnan|chest|heart|joint|medic/i);
    });

    it('held says what the number is: 40 different people, through the end and a changed profile', async () => {
      const goals = ['fat_loss', 'muscle_gain', 'maintenance'] as const;
      const acts = ['sedentary', 'light', 'moderate', 'active'] as const;
      for (let i = 0; i < 40; i++) {
        const age = [14, 16, 17, 18, 25, 44, 61][i % 7];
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

    it('a yes taken back after the end (no page sends it): what Roman reads', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      await end(id);
      await answer(id, { P3: 'no' });
      await show('a yes taken back after the end', id, () => []);
      await answer(id, { P3: 'yes' });
      expect((await reads(id)).context).toMatchObject({
        macro_method: { held: true },
        targets: { calories: KEEP[0] },
      });
    });
    it('a yes given only after the end: the number is lifted and told as held', async () => {
      const id = await answered(await joined());
      await end(id);
      expect((await reads(id)).context.macro_method.held).toBe(false);
      await answer(id, { P1: 'yes' });
      expect((await reads(id)).context).toMatchObject({
        macro_method: { held: true },
        targets: { calories: KEEP[0] },
      });
    });
    it('before the end, with no row yet: the number of the profile is told right', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      expect(await rows(id)).toHaveLength(0);
      expect((await reads(id)).context).toMatchObject({
        macro_method: { held: true },
        targets: { calories: KEEP[0] },
      });
      const open = await joined();
      expect((await reads(open)).context).toMatchObject({
        macro_method: { held: null },
        targets: { source: 'none' },
      });
    });
  });

  describe('LO: the end', () => {
    const userLock = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`;

    it('no live row: dated with the end itself, as on main', async () => {
      for (const over of [{}, { P3: 'yes' }]) {
        const id = await answered(await joined(), over);
        await end(id);
        const i = await prisma.clientOnboardingIntake.findUniqueOrThrow({
          where: { client_id: id },
        });
        const all = await rows(id);
        expect(all).toHaveLength(1);
        expect(+all[0].effective_from).toBe(+(i.completed_at ?? 0));
      }
    });

    it.each<[string, Record<string, unknown>, number, Four]>([
      ['17 years', { B2: born(17) }, 1700, sum({ age_years: 17, goal: 'maintenance' })],
      ['a man under the floor', { B1: 'male' }, 1400, sum({ sex: 'male' })],
    ])(
      "%s: a low number written while the end runs lies under the server's",
      async (_w, over, kcal, want) => {
        const id = await joined();
        await answer(id, { B1: 'female' });
        const write = await stale(id, kcal);
        await answered(id, over);
        const [shown] = await heldUp(userLock(id), [() => end(id), write]);
        expect(shown).toMatchObject({ shown: want });
        expect(await read(id)).toEqual(everywhere(want));
        expect(await rows(id)).toHaveLength(2);
      },
    );

    it('the coach gives a new number after it: it counts at once', async () => {
      const id = await joined();
      const write = await stale(id, 1700);
      await answered(id, { P3: 'yes' });
      await heldUp(userLock(id), [() => end(id), write]);
      await coachSets(id, 2400);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2400);
      expect((await reads(id)).context.macro_method.held).toBe(false);
      expect((await end(id)).shown).toEqual(KEEP);
      expect(await rows(id)).toHaveLength(3);
    });

    it('SEEN, not asked: the same stale save, written after the end has the profile', async () => {
      const id = await joined();
      const write = await stale(id, 1700);
      await answered(id, { P3: 'yes' });
      const { shown } = await end(id);
      await write();
      say(
        'stale save after the end: the last step',
        shown[0],
        'the client reads',
        (await macros.getCurrentForSelf(id))?.calories_kcal,
      );
      const { context } = await reads(id);
      say('Roman reads', context.targets, 'held', context.macro_method.held);
    });
  });
});
