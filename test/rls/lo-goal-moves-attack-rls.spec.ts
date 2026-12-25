/**
 * GOAL-MOVES-BE: a client who changes the goal (or anything else the daily number is worked out
 * from) reads the new number at once, on every page that names it. The real services on the
 * replayed migration chain: the consultation is filled in and completed, Edit profile is saved,
 * and then each reader is asked, the client's, Roman's and the coach's.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay, as the API's own connection.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import { CopilotService } from '../../src/copilot/copilot.service';
import { LogService } from '../../src/log/log.service';
import { computeMacros, resolveMacroInputs, type MacroInputs } from '../../src/macros/macro-calculator';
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
import { UpdateProfileDto } from '../../src/profile/profile.dto';
import { ProfileService } from '../../src/profile/profile.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('lo-attack-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const ROOT = join(__dirname, '../..');
const DAY = 86_400_000;
const pooled = (url: string) => `${url}${url.includes('?') ? '&' : '?'}connection_limit=12`;
const day = (d: Date) => d.toISOString().slice(0, 10);
/** A date of birth that makes the person `years` old, with the last birthday `ago` days ago. */
const born = (years: number, ago = 30) => {
  const d = new Date(Date.now() - ago * DAY);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return day(d);
};

type Goal = MacroInputs['goal'];
type Four = [kcal: number, protein: number, carbs: number, fat: number];
type Row = { calories_kcal: number; protein_g: number; carbs_g: number; fats_g: number };
const four = (t: Row): Four => [t.calories_kcal, t.protein_g, t.carbs_g, t.fats_g];

/** A woman of 150 lb, 165 cm and 36 years: the one calculator's numbers. */
const PERSON: MacroInputs = {
  weight_lbs: 150,
  height_cm: 165,
  age_years: 36,
  sex: 'female',
  activity_level: 'moderate',
  goal: 'fat_loss',
};
const sum = (goal: Goal, over: Partial<MacroInputs> = {}): Four => {
  const m = computeMacros({ ...PERSON, ...over, goal });
  return [m.calories, m.protein_g, m.carbs_g, m.fat_g];
};
const KEEP = sum('maintenance');

(DB_URL ? describe : describe.skip)('LO attack: the number after a change', () => {
  const prisma = new PrismaService({ datasources: { db: { url: pooled(DB_URL) } } });
  const onboarding = new OnboardingService(
    prisma,
    new WorkoutBuilderService(prisma),
    new SubCoachScopeService(prisma),
  );
  const profiles = new ProfileService(prisma);
  const macros = new MacrosService(prisma);
  const coachPage = new CoachMacrosController(macros);
  const none = fakeOf<never>({});
  const log = new LogService(prisma, none, none, none, none);
  const copilot = new CopilotService(prisma, grantAllEgress());
  const roman = new RomanClientContextService(
    prisma,
    new RomanConsultationIntakeSource(prisma),
    grantAllEgress(),
  );
  const coachContext = new ClientContextService(prisma);
  const suggestions = new ClientPathChangeMaterializer(prisma, grantAllEgress(), macros);
  const [K, L] = [randomUUID(), randomUUID()];

  const user = async (
    role: 'coach' | 'student',
    coach_id: string | null = null,
    id = randomUUID(),
  ) => {
    const data = { id, supabase_id: id, email: `loatk-${id}`, name: 'Live person', role, coach_id };
    await prisma.user.create({ data });
    return id;
  };
  const save = (id: string, body: UpdateProfileDto, now?: Date) =>
    profiles.updateProfile(id, body, now);
  /** What Edit profile sends: the whole form, whatever was touched on it. */
  const form = (over: UpdateProfileDto = {}): UpdateProfileDto => ({
    sex: 'female',
    dob: born(36),
    current_weight: 150,
    height_cm: 165,
    activity_level: 'moderate',
    primary_goal: 'lose_moderate',
    workout_days_per_week: 3,
    gym_membership: 'yes_regular',
    ...over,
  });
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
    ...Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no'])),
  };
  const answer = (id: string, answers: Record<string, unknown>, now?: Date) =>
    onboarding.saveConsultation(id, { version: CONSULTATION_VERSION, answers }, now);
  /** A client who signed up and finished the consultation at `now`, chapter by chapter. */
  const signedUp = async (
    coach: string | null = K,
    over: Record<string, unknown> = {},
    now = new Date(),
  ) => {
    const id = await user('student', coach);
    const copy_version = CONSULT_CONSENT_V20;
    const text_sha256 = consultConsentTextSha256(copy_version);
    const agreed = { agreed: true, agreed_at: now.toISOString(), plan_renewal_offers: false };
    await answer(id, { P0: { ...agreed, copy_version, text_sha256 } }, now);
    for (const [k, v] of Object.entries({ ...ANSWERS, C1: day(now), ...over })) {
      await answer(id, { [k]: v }, now);
    }
    expect(await rows(id)).toHaveLength(0);
    await onboarding.complete(id, now);
    return id;
  };
  /** The client's targets, oldest first. */
  const rows = (id: string) =>
    prisma.macroTarget.findMany({ where: { client_id: id }, orderBy: { effective_from: 'asc' } });
  const target = (kcal: number, over: object = {}) => ({
    calories_kcal: kcal,
    protein_g: 140,
    carbs_g: 180,
    fats_g: 60,
    ...over,
  });
  /** Each place that names the daily number, asked now. */
  const read = async (id: string, coach: string | null = K) => {
    const mine = await macros.getCurrentForSelf(id);
    const today = (await log.getDaily(id, day(new Date()))).macro_targets;
    const told = (await roman.buildFresh({ id, role: 'student' })).context.targets;
    const ai = (await coachContext.build(id)).prescribed;
    const req = fakeOf<Parameters<CoachMacrosController['current']>[0]>({ user: { id: coach } });
    const theirs = coach ? await coachPage.current(req, id) : null;
    return {
      'Home, Food, Macros and the meal plan': mine && four(mine),
      "the day's log": [today.calories, today.protein_g, today.carbs_g, today.fat_g],
      Roman: [told.calories, told.protein_g, told.carbs_g, told.fat_g],
      "Roman's week": (await copilot.week(id)).target?.kcal ?? null,
      "the coach's assistant": [ai.calories, ai.protein_g, ai.carbs_g, ai.fat_g],
      ...(coach ? { "the coach's page": theirs && four(theirs) } : {}),
    };
  };
  const everywhere = (n: Four, coach: string | null = K) => ({
    'Home, Food, Macros and the meal plan': n,
    "the day's log": n,
    Roman: n,
    "Roman's week": n[0],
    "the coach's assistant": n,
    ...(coach ? { "the coach's page": n } : {}),
  });

  /** Runs `work` while another transaction holds a row; lets go once `waiters` of them wait. */
  const heldUp = async (
    table: 'UserProfile' | 'User',
    id: string,
    work: Array<() => Promise<unknown>>,
  ) => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    let held: () => void = () => undefined;
    const holding = new Promise<void>((r) => (held = r));
    const column = table === 'User' ? 'id' : 'user_id';
    const blocker = prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "${column}" = $1 FOR UPDATE`, id);
        held();
        await released;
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
    await Promise.all(running);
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

  const stored = async (id: string) => prisma.userProfile.findUniqueOrThrow({ where: { user_id: id } });
  /** The one calculator over the row as it is stored now. */
  const calc = async (id: string, hold = false, at = new Date()): Promise<Four> => {
    const p = await stored(id);
    const r = resolveMacroInputs(p, at);
    if (!r.ok) throw new Error('incomplete');
    const m = computeMacros({ ...r.inputs, screening_yes: hold });
    return [m.calories, m.protein_g, m.carbs_g, m.fat_g];
  };
  /** A client with a complete profile and the server's own number, without the long consultation. */
  const quick = async (coach: string | null = K, first: UpdateProfileDto = {}) => {
    const id = await user('student', coach);
    await save(id, form(first));
    const [kcal, p, c, f] = await calc(id);
    const at = new Date(Date.now() - 30 * DAY);
    await prisma.macroTarget.create({
      data: {
        id: `auto-${randomUUID()}`, client_id: id, coach_id: coach ?? id, calories_kcal: kcal, protein_g: p,
        carbs_g: c, fats_g: f, notes: 'Initial target from the consultation (mifflin_st_jeor).', effective_from: at,
      },
    });
    return id;
  };
  const same = async (id: string, want: Four, coach: string | null = K) =>
    expect(await read(id, coach)).toEqual(everywhere(want, coach));

  describe('a month after the sign-up', () => {
    const then = new Date(Date.now() - 31 * DAY);
    it('A1 the coach never touched the number: Build muscle is read everywhere', async () => {
      const id = await signedUp(K, { B2: born(36, 200) }, then);
      await same(id, sum('fat_loss'));
      await save(id, form({ dob: born(36, 200), primary_goal: 'gain' }));
      await same(id, sum('muscle_gain'));
    });
    it('A2 the coach set it: not one of seven changed inputs moves it, no row is written', async () => {
      const id = await signedUp(K, { B2: born(36, 200) }, then);
      await macros.createForClient(K, id, target(1900));
      for (const over of [
        { primary_goal: 'gain' }, { current_weight: 190 }, { target_weight: 170 }, { height_cm: 180 },
        { activity_level: 'very_active' }, { sex: 'male' }, { dob: born(22) },
      ] as UpdateProfileDto[]) {
        await save(id, form(over));
        await same(id, [1900, 140, 180, 60]);
      }
      expect(await rows(id)).toHaveLength(2);
    });
    it('A3 without a coach, then with one: the number moves on both sides of the join', async () => {
      const id = await signedUp(null, { B2: born(36, 200) }, then);
      await save(id, form({ dob: born(36, 200), primary_goal: 'gain' }));
      await same(id, sum('muscle_gain'), null);
      await prisma.user.update({ where: { id }, data: { coach_id: L } });
      await same(id, sum('muscle_gain'), L);
      await save(id, form({ dob: born(36, 200), primary_goal: 'maintain' }));
      await same(id, KEEP, L);
      await macros.createForClient(L, id, target(2050));
      await save(id, form({ dob: born(36, 200), primary_goal: 'gain' }));
      await same(id, [2050, 140, 180, 60], L);
    });
    it('A4 signed up in kilograms, a birthday since: the form as the phone fills it from the saved row writes nothing', async () => {
      for (const kg of [68.3, 71.77, 54.05, 93.333]) {
        const id = await signedUp(
          K,
          { B2: born(36), B3: { height_cm: 170.18, weight_kg: kg, unit: 'metric' }, B4: 141.27 },
          new Date(Date.now() - 100 * DAY),
        );
        const p = await stored(id);
        const asPhone = (goal: UpdateProfileDto['primary_goal']): UpdateProfileDto => ({
          sex: 'female', dob: p.date_of_birth!.toISOString().slice(0, 10),
          current_weight: Number(String(p.current_weight_lbs)), target_weight: Number(String(p.target_weight_lbs)),
          height_cm: Number(String(p.height_cm)), activity_level: 'moderate', primary_goal: goal,
          workout_days_per_week: 3, gym_membership: 'yes_regular', tdee: 2200, calorie_target: 1700,
          protein_target: 141, carbs_target: 100, fat_target: 50,
        });
        const body = plainToInstance(UpdateProfileDto, asPhone('lose_moderate'));
        expect(validateSync(body, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
        await save(id, body);
        expect(await rows(id)).toHaveLength(1);
        await save(id, plainToInstance(UpdateProfileDto, asPhone('gain')));
        expect(await rows(id)).toHaveLength(2);
        await same(id, await calc(id));
      }
    });
  });

  describe('random walks against a plain model', () => {
    const rng = (seed: number) => () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    type M = { four: Four; auto: boolean; id?: string; gone?: boolean };
    const walk = async (seed: number, hold: boolean, teen: boolean) => {
      const r = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
      const dobs = teen ? [born(16), born(17)] : [born(22), born(36), born(51), born(64)];
      const id = await user('student', K);
      let body = form({ dob: dobs[0] });
      await save(id, body);
      if (hold) {
        await prisma.clientOnboardingIntake.create({
          data: { client_id: id, version: CONSULTATION_VERSION, answers: {}, screening_any_yes: true },
        });
        await save(id, body);
      }
      const start = await calc(id, hold);
      await prisma.macroTarget.create({
        data: {
          id: `auto-${randomUUID()}`, client_id: id, coach_id: K, calories_kcal: start[0], protein_g: start[1],
          carbs_g: start[2], fats_g: start[3], effective_from: new Date(Date.now() - DAY),
        },
      });
      const model: M[] = [{ four: start, auto: true }];
      const live = () => [...model].reverse().find((m) => !m.gone)!;
      const trail: string[] = [];
      /** The rule in plain words: under maintenance is lifted for a kept client; the server's own follows a change. */
      const follow = async (moved: boolean) => {
        const res = resolveMacroInputs(await stored(id), new Date());
        if (!res.ok) throw new Error('model');
        const m = computeMacros({ ...res.inputs, screening_yes: hold });
        const want: Four = [m.calories, m.protein_g, m.carbs_g, m.fat_g];
        const l = live();
        const low = (hold || teen) && l.four[0] < Math.max(m.floor_kcal, m.tdee);
        const off = l.auto && (moved ? String(l.four) !== String(want) : hold && l.four[0] !== want[0]);
        if (low || off) model.push({ four: want, auto: true });
      };
      for (let i = 0; i < 14; i++) {
        const op = pick(['change', 'change', 'change', 'change', 'same', 'water', 'coach', 'archive']);
        if (op === 'change') {
          const over = pick<UpdateProfileDto>([
            { primary_goal: pick(['lose_moderate', 'maintain', 'gain']) },
            { current_weight: pick([98, 131.4, 150, 203.7, 310]) },
            { target_weight: pick([95, 128.5, 180]) },
            { height_cm: pick([148, 165.1, 193]) },
            { activity_level: pick(['sedentary', 'light', 'moderate', 'active', 'very_active']) },
            { sex: pick(['female', 'male', 'prefer_not_to_say']) },
            { dob: pick(dobs) },
          ]);
          const next = { ...body, ...over };
          const moved = JSON.stringify(next) !== JSON.stringify(body);
          body = next;
          await save(id, body);
          await follow(moved);
        } else if (op === 'same') {
          await save(id, body);
          await follow(false);
        } else if (op === 'water') {
          await save(id, { water_goal_oz: pick([60, 80, 100]) });
          await follow(false);
        } else if (op === 'coach') {
          const kcal = 5200 + Math.floor(r() * 900);
          const t = await macros.createForClient(K, id, target(kcal));
          model.push({ four: [kcal, 140, 180, 60], auto: false, id: t.id });
        } else {
          const own = [...model].reverse().find((m) => !m.auto && !m.gone);
          if (own) {
            await macros.archiveByCoach(K, own.id!);
            own.gone = true;
          }
        }
        trail.push(op);
        const got = await read(id);
        const want = everywhere(live().four);
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          throw new Error(`seed ${seed} step ${i} ${trail.join()} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
        }
        await new Promise((x) => setTimeout(x, 2));
      }
      expect(await rows(id)).toHaveLength(model.length);
    };
    it('B1 24 walks, nobody held', async () => {
      for (let s = 1; s <= 24; s++) await walk(s * 7919, false, false);
    }, 240_000);
    it('B2 12 walks with a health yes', async () => {
      for (let s = 1; s <= 12; s++) await walk(s * 104729, true, false);
    }, 240_000);
    it('B3 12 walks of 16 and 17 years', async () => {
      for (let s = 1; s <= 12; s++) await walk(s * 1299709, false, true);
    }, 240_000);
  });

  describe('real races, nobody held up on purpose', () => {
    it('C1 30 rounds: two saves and a new number of the coach at once: the coach stands each time', async () => {
      const bad: string[] = [];
      for (let i = 0; i < 30; i++) {
        const id = await quick();
        const work = [
          () => save(id, { primary_goal: 'gain' }),
          () => macros.createForClient(K, id, target(2222)),
          () => save(id, { current_weight: 160 + i }),
        ];
        for (let k = 0; k < i % 3; k++) work.push(work.shift()!);
        await Promise.all(work.map((w) => w()));
        const now = await macros.getCurrentForSelf(id);
        if (now?.calories_kcal !== 2222) bad.push(`${i}:${now?.calories_kcal}`);
      }
      expect(bad).toEqual([]);
    }, 120_000);
    it('C2 30 rounds: four saves of the client at once: the number is that of the profile left behind', async () => {
      const bad: string[] = [];
      for (let i = 0; i < 30; i++) {
        const id = await quick();
        await Promise.all([
          save(id, { primary_goal: 'gain' }), save(id, { current_weight: 160 + i }),
          save(id, { height_cm: 170 + i / 2 }), save(id, { activity_level: 'active' }),
        ]);
        await new Promise((x) => setTimeout(x, 5));
        const now = await macros.getCurrentForSelf(id);
        if (String(now && four(now)) !== String(await calc(id))) bad.push(`${i}`);
      }
      expect(bad).toEqual([]);
    }, 120_000);
  });

  describe('what stands beside it (each passes when it is so)', () => {
    it('F1 Roman is told that the coach set the number the server worked out', async () => {
      const id = await signedUp();
      const source = async () => (await roman.buildFresh({ id, role: 'student' })).context.targets.source;
      expect(await source()).toBe('coach_set');
      await save(id, form({ primary_goal: 'gain' }));
      expect(await source()).toBe('coach_set');
      expect((await copilot.week(id)).target?.set_by).toBeNull();
    });
    it("F2 a coach's number set before the consultation ends is under the server's after it", async () => {
      const id = await user('student', K);
      const copy_version = CONSULT_CONSENT_V20;
      const text_sha256 = consultConsentTextSha256(copy_version);
      const agreed = { agreed: true, agreed_at: new Date().toISOString(), plan_renewal_offers: false };
      await answer(id, { P0: { ...agreed, copy_version, text_sha256 } });
      await macros.createForClient(K, id, target(2222));
      await answer(id, { ...ANSWERS, C1: day(new Date()) });
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2222);
      await onboarding.complete(id);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(sum('fat_loss')[0]);
    });
    it("F3 a client who left the coach keeps the former coach's number, whatever the goal", async () => {
      const id = await signedUp();
      await macros.createForClient(K, id, target(2222));
      await prisma.user.update({ where: { id }, data: { coach_id: null } });
      await save(id, form({ primary_goal: 'gain' }));
      await same(id, [2222, 140, 180, 60], null);
    });
    it('F4 an answer of the consultation saved after its end puts the first goal back on the profile', async () => {
      const id = await signedUp();
      await save(id, form({ primary_goal: 'gain' }));
      await answer(id, { P3: 'no' });
      expect((await stored(id)).goal_type).toBe('fat_loss');
      await same(id, sum('fat_loss'));
    });
    it('F5 a birthday since and a save of the water goal: the profile number and the live one differ', async () => {
      const id = await signedUp(K, {}, new Date(Date.now() - 100 * DAY));
      await save(id, { water_goal_oz: 90 });
      const p = await stored(id);
      expect(p.macro_target_calories).toBe(sum('fat_loss')[0]);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(sum('fat_loss', { age_years: 35 })[0]);
    });
    it.each([
      ['17 years', { dob: born(17) }, false],
      ['a health yes', { dob: born(36) }, true],
    ] as Array<[string, UpdateProfileDto, boolean]>)(
      "F6 %s: a weight typed wrong lifts the coach's 2900, and typed right again the server's maintenance stands, not the coach's",
      async (_who, over, hold) => {
        const id = await quick(K, over);
        if (hold) {
          await prisma.clientOnboardingIntake.create({
            data: { client_id: id, version: CONSULTATION_VERSION, answers: {}, screening_any_yes: true },
          });
        }
        await macros.createForClient(K, id, target(2900));
        await save(id, form({ ...over, current_weight: 350 }));
        const lifted = (await macros.getCurrentForSelf(id))?.calories_kcal ?? 0;
        expect(lifted).toBeGreaterThan(2900);
        await save(id, form(over));
        const back = await macros.getCurrentForSelf(id);
        expect({ kcal: back?.calories_kcal, by: back?.id?.slice(0, 5) }).toEqual({ kcal: (await calc(id, hold))[0], by: 'auto-' });
        expect(back?.calories_kcal).toBeLessThan(2900);
      },
    );
  });
});
