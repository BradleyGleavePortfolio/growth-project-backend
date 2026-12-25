/**
 * LS review of growth-project-backend 1410, round 1. The harness is the one of goal-moves-rls.spec.ts.
 * R1, R2: C1 (checks before the lock). R3: C2 (Roman's source). R4: C3 (a lifted coach number).
 * R5, R6 are green here and red once the coach's clock is read before the lock (C4).
 * GOAL-MOVES-BE: a client who changes the goal (or anything else the daily number is worked out
 * from) reads the new number at once, on every page that names it. The real services on the
 * replayed migration chain: the consultation is filled in and completed, Edit profile is saved,
 * and then each reader is asked, the client's, Roman's and the coach's.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay, as the API's own connection.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import { CopilotService } from '../../src/copilot/copilot.service';
import { LogService } from '../../src/log/log.service';
import {
  computeMacros,
  resolveMacroInputs,
  type MacroInputs,
} from '../../src/macros/macro-calculator';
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
import type { UpdateProfileDto } from '../../src/profile/profile.dto';
import { ProfileService } from '../../src/profile/profile.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('goal-moves-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

(DB_URL ? describe : describe.skip)('LS attack: make the number wrong', () => {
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
    const data = { id, supabase_id: id, email: `goal-${id}`, name: 'Live person', role, coach_id };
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

  const last = async (id: string) => (await rows(id)).slice(-1)[0];
  const mine = async (id: string) => {
    const t = await macros.getCurrentForSelf(id);
    return t && four(t);
  };
  const profileOf = (id: string) =>
    prisma.userProfile.findUniqueOrThrow({ where: { user_id: id } });
  /** The calculator on the stored profile, with the stored health answers. */
  const oracle = async (id: string) => {
    const p = await profileOf(id);
    const r = resolveMacroInputs(p, new Date());
    if (!r.ok) throw new Error('incomplete');
    const intake = await prisma.clientOnboardingIntake.findUnique({ where: { client_id: id } });
    return computeMacros({ ...r.inputs, screening_yes: intake?.screening_any_yes === true });
  };
  const own = async (id: string): Promise<Four> => {
    const m = await oracle(id);
    return [m.calories, m.protein_g, m.carbs_g, m.fat_g];
  };

  /** S1 without the wait: works on main too, where the coach's save takes no lock. */
  const together = async (
    id: string,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => (release = r));
    let held: () => void = () => undefined;
    const holding = new Promise<void>((r) => (held = r));
    const blocker = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
        held();
        await released;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await holding;
    const one = first();
    await new Promise((r) => setTimeout(r, 300));
    const two = second();
    await new Promise((r) => setTimeout(r, 300));
    release();
    await blocker;
    await Promise.all([one, two]);
  };

  it('R1 the client saves a yes and the coach saves 1500 at the same moment: a held client reads maintenance', async () => {
    const id = await signedUp();
    let refused = false;
    await together(
      id,
      () => answer(id, { P3: 'yes' }),
      () => macros.createForClient(K, id, target(1500)).catch(() => (refused = true)),
    );
    expect((await oracle(id)).maintenance_hold).toBe(true);
    expect({ kcal: (await mine(id))?.[0], refused }).toEqual({ kcal: KEEP[0], refused: true });
  });

  it('R2 a client of 17 saves more weight and the coach saves the old maintenance at the same moment', async () => {
    const id = await signedUp(K, { B2: born(17), G1: 'maintenance' });
    const old = sum('maintenance', { age_years: 17 })[0];
    let refused = false;
    await together(
      id,
      () => save(id, { current_weight: 180 }),
      () => macros.createForClient(K, id, target(old)).catch(() => (refused = true)),
    );
    expect({ kcal: (await mine(id))?.[0], refused }).toEqual({
      kcal: sum('maintenance', { age_years: 17, weight_lbs: 180 })[0],
      refused: true,
    });
  });

  it('R3 a goal changed by the client is not told as set by the coach: Roman, the week, the coach row', async () => {
    const id = await signedUp();
    await save(id, form({ primary_goal: 'gain' }));
    const told = (await roman.buildFresh({ id, role: 'student' })).context.targets;
    const week = (await copilot.week(id)).target;
    expect({ roman: told.source, week: week?.set_by, note: week?.note }).toEqual({
      roman: 'onboarding_calculated',
      week: null,
      note: null,
    });
  });

  it('R4 a 17-year-old whose coach number was lifted once: later goals leave the coach number or maintenance', async () => {
    const teen = { age_years: 17 };
    const id = await signedUp(K, { B2: born(17), G1: 'maintenance' });
    const keep = sum('maintenance', teen)[0];
    await macros.createForClient(K, id, target(keep + 20));
    const heavier = { ...teen, weight_lbs: 156 };
    await save(id, form({ dob: born(17), primary_goal: 'maintain', current_weight: 156 }));
    const lifted = (await mine(id))?.[0];
    expect(lifted).toBe(sum('maintenance', heavier)[0]);
    await save(id, form({ dob: born(17), primary_goal: 'gain', current_weight: 156 }));
    const gain = (await mine(id))?.[0];
    await save(id, form({ dob: born(18, 0), primary_goal: 'lose_moderate', current_weight: 156 }));
    const eighteen = (await mine(id))?.[0];
    expect({ coach: keep + 20, lifted, gain, eighteen }).toEqual({
      coach: keep + 20,
      lifted,
      gain: lifted,
      eighteen: lifted,
    });
  });

  const GOALS = ['gain', 'lose_moderate', 'maintain'] as const;
  it('R5 (green) a coach number in the middle of nine saves, twelve clients: it always stands', async () => {
    const read9: Array<number | undefined> = [];
    for (let n = 0; n < 12; n += 1) {
      const id = await signedUp();
      const work = Array.from(
        { length: 9 },
        (_, i) => () =>
          save(
            id,
            i % 2
              ? { primary_goal: GOALS[(i + n) % 3] }
              : { current_weight: 151 + ((i * 7 + n) % 40) },
          ),
      );
      const all: Array<() => Promise<unknown>> = [...work];
      all.splice(n % 10, 0, () => macros.createForClient(K, id, target(2222)));
      await Promise.all(all.map((f) => f()));
      await new Promise((r) => setTimeout(r, 20));
      read9.push((await mine(id))?.[0]);
    }
    expect(read9).toEqual(Array.from({ length: 12 }, () => 2222));
  }, 120_000);

  it('R6 (green) a coach whose request began before the clock of the save and got the profile last still stands', async () => {
    const id = await signedUp();
    const ahead = new Date(Date.now() + 200);
    await heldUp('UserProfile', id, [
      () => save(id, { primary_goal: 'gain' }, ahead),
      () => macros.createForClient(K, id, target(2222)),
      // Keeps the row held until the clock of the save has passed.
      async () => {
        await new Promise((r) => setTimeout(r, 400));
        await save(id, { water_goal_oz: 71 });
      },
    ]);
    expect((await mine(id))?.[0]).toBe(2222);
  });
});
