/**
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
import type { UpdateProfileDto } from '../../src/profile/profile.dto';
import { ProfileService } from '../../src/profile/profile.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

jest.mock('../../src/profile/profile.service', () => jest.requireActual('../../src/profile/profile.service.main'));
jest.mock('../../src/macros/macros.service', () => jest.requireActual('../../src/macros/macros.service.main'));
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

(DB_URL ? describe : describe.skip)('a changed goal moves the number the client reads', () => {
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

  describe('the number the server worked out', () => {
    it('Lose weight to Build muscle: each place reads the new number at once; one new row, the old one kept', async () => {
      const id = await signedUp();
      expect(await read(id)).toEqual(everywhere(sum('fat_loss')));
      expect(sum('fat_loss')[0]).toBe(KEEP[0] - 500);
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain')));
      expect(sum('muscle_gain')[0]).toBe(KEEP[0] + 300);
      const [first, second, ...more] = await rows(id);
      expect(more).toEqual([]);
      expect(four(first)).toEqual(sum('fat_loss'));
      expect(first.archived_at).toBeNull();
      expect(second).toMatchObject({ coach_id: K, notes: 'Updated after a profile change.' });
      expect(second.id).toMatch(/^auto-/);
    });

    it.each<[string, UpdateProfileDto, Four]>([
      ['the weight', { current_weight: 180 }, sum('fat_loss', { weight_lbs: 180 })],
      ['the goal weight', { target_weight: 130 }, sum('fat_loss', { target_weight_lbs: 130 })],
      ['the height', { height_cm: 175 }, sum('fat_loss', { height_cm: 175 })],
      ['the activity', { activity_level: 'active' }, sum('fat_loss', { activity_level: 'active' })],
      ['the sex', { sex: 'male' }, sum('fat_loss', { sex: 'male' })],
      ['the date of birth', { dob: born(50) }, sum('fat_loss', { age_years: 50 })],
    ])(
      '%s changed: each place reads it, for a client without a coach too',
      async (_what, over, want) => {
        const id = await signedUp(null);
        await save(id, form(over));
        expect(want).not.toEqual(sum('fat_loss'));
        expect(await read(id, null)).toEqual(everywhere(want, null));
        expect((await rows(id)).map((r) => r.coach_id)).toEqual([id, id]);
      },
    );

    it('the goal there and back: the first number again, each step kept; the same save twice writes one row', async () => {
      const id = await signedUp();
      await save(id, form({ primary_goal: 'gain' }));
      await save(id, form({ primary_goal: 'gain' }));
      expect(await rows(id)).toHaveLength(2);
      await save(id, form());
      expect(await read(id)).toEqual(everywhere(sum('fat_loss')));
      expect((await rows(id)).map((r) => r.calories_kcal)).toEqual([
        KEEP[0] - 500,
        KEEP[0] + 300,
        KEEP[0] - 500,
      ]);
    });

    it('nothing the number is worked out from changed: no row, also with a birthday since', async () => {
      // Signed up 100 days ago at 35; 36 since 30 days ago.
      const id = await signedUp(K, {}, new Date(Date.now() - 100 * DAY));
      const before = sum('fat_loss', { age_years: 35 });
      expect(before).not.toEqual(sum('fat_loss'));
      for (const body of [
        form(),
        form({ water_goal_oz: 90 }),
        form({ weight_unit: 'lbs', avatar_url: 'https://example.com/a.png' }),
        form({ food_preferences: ['Rice'], diet_restrictions: ['Peanuts'] }),
        { water_goal_oz: 80 },
        {},
      ]) {
        await save(id, body);
      }
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toEqual(everywhere(before));
    });

    it('a consultation sent again after its end writes no second row; completing it again neither', async () => {
      const id = await signedUp();
      await answer(id, ANSWERS);
      await onboarding.complete(id);
      expect(await rows(id)).toHaveLength(1);
    });

    it('a client without any target reads the profile number, which moves as before', async () => {
      const id = await user('student', K);
      await save(id, form());
      expect(await read(id)).toMatchObject({ "the day's log": sum('fat_loss') });
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id)).toMatchObject({
        'Home, Food, Macros and the meal plan': sum('muscle_gain'),
        "the day's log": sum('muscle_gain'),
        "the coach's assistant": sum('muscle_gain'),
        "the coach's page": null,
      });
      expect(await rows(id)).toHaveLength(0);
    });
  });

  describe("the coach's number", () => {
    const COACHED: Four = [2222, 140, 180, 60];

    it('never moves by a change of the client, also with a new coach, who reads the client from then on', async () => {
      const id = await signedUp();
      await macros.createForClient(K, id, target(2222));
      await save(id, form({ primary_goal: 'gain', current_weight: 170 }));
      expect(await read(id)).toEqual(everywhere(COACHED));
      await prisma.user.update({ where: { id }, data: { coach_id: L } });
      await save(id, form({ activity_level: 'active' }));
      expect(await read(id, L)).toEqual(everywhere(COACHED, L));
      expect(await rows(id)).toHaveLength(2);
    });

    it("the server's own number moves on after a change of coach; the new coach reads it, the former does not", async () => {
      const id = await signedUp();
      await prisma.user.update({ where: { id }, data: { coach_id: L } });
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id, L)).toEqual(everywhere(sum('muscle_gain'), L));
      await expect(macros.listForClientByCoach(K, id)).rejects.toThrow('Client not found');
    });

    it("dated ahead: the client's number moves today, and the coach's stands from its day on", async () => {
      const id = await signedUp();
      const effective_from = new Date(Date.now() + 7 * DAY).toISOString();
      await macros.createForClient(K, id, target(2222, { effective_from }));
      await save(id, form({ primary_goal: 'gain' }));
      expect(await macros.getCurrentForSelf(id).then((t) => t && four(t))).toEqual(
        sum('muscle_gain'),
      );
      const then = (await copilot.week(id, new Date(Date.now() + 8 * DAY))).target;
      expect(then).toMatchObject({ kcal: 2222, previous_kcal: KEEP[0] + 300 });
    });

    it("archived: the server's number under it is the client's again and moves", async () => {
      const id = await signedUp();
      const own = await macros.createForClient(K, id, target(2222));
      await macros.archiveByCoach(K, own.id);
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain')));
    });

    it("Roman's open suggestion refuses a number that has moved; one the coach approves is the coach's", async () => {
      const id = await signedUp();
      const suggest = async (to_kcal: number) => {
        const [now] = (await rows(id)).slice(-1);
        const payload = {
          kind: 'set_calorie_target',
          target_id: now.id,
          from_kcal: now.calories_kcal,
          to_kcal,
        };
        const who = { requester_id: id, subject_user_id: id, tenant_coach_id: K };
        const data = { capability: 'client_path_change', status: 'pending', ...who, payload };
        return prisma.aiActionDraft.create({ data });
      };
      const open = await suggest(1800);
      await save(id, form({ primary_goal: 'gain' }));
      await expect(suggestions.materialize(open)).rejects.toMatchObject({
        response: { code: 'COPILOT_PLAN_CHANGED' },
      });
      expect(await rows(id)).toHaveLength(2);
      await suggestions.materialize(await suggest(2300));
      await save(id, form());
      expect((await read(id))["Roman's week"]).toBe(2300);
    });
  });

  describe('the holds', () => {
    it('a yes in the health questions: maintenance under each goal, no row for a goal or a birthday', async () => {
      const id = await signedUp(K, { P3: 'yes' }, new Date(Date.now() - 100 * DAY));
      const before = sum('maintenance', { age_years: 35 });
      await save(id, form({ water_goal_oz: 90 }));
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toEqual(everywhere(before));
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id)).toEqual(everywhere(KEEP));
      await save(id, form({ primary_goal: 'lose_moderate' }));
      expect(await read(id)).toEqual(everywhere(KEEP));
      expect((await rows(id)).map((r) => r.notes).slice(1)).toEqual([
        'Updated after a profile change (held at maintenance).',
      ]);
    });

    it('held and then not any more: the number stays until the client changes something, then it is the full one', async () => {
      const id = await signedUp(K, { P3: 'yes' });
      await answer(id, { P3: 'no' });
      await save(id, form({ water_goal_oz: 90 }));
      expect(await read(id)).toEqual(everywhere(KEEP));
      await save(id, form({ primary_goal: 'gain' }));
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain')));
    });

    it('17 years: Build muscle adds 300, Lose weight goes back to maintenance and never under it', async () => {
      const teen = { age_years: 17 };
      const id = await signedUp(K, { B2: born(17) });
      expect(await read(id)).toEqual(everywhere(sum('fat_loss', teen)));
      expect(sum('fat_loss', teen)[0]).toBe(sum('maintenance', teen)[0]);
      await save(id, form({ dob: born(17), primary_goal: 'gain' }));
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain', teen)));
      await save(id, form({ dob: born(17) }));
      expect(await read(id)).toEqual(everywhere(sum('fat_loss', teen)));
      expect((await rows(id)).pop()?.notes).toBe(
        'Updated after a profile change (no deficit under 18).',
      );
    });

    it('the calorie floor holds a number that moves', async () => {
      const small = {
        weight_lbs: 100,
        height_cm: 150,
        age_years: 45,
        activity_level: 'sedentary',
      } as const;
      const id = await signedUp();
      const body = {
        current_weight: 100,
        height_cm: 150,
        dob: born(45),
        activity_level: 'sedentary',
      } as const;
      await save(id, form(body));
      expect(sum('fat_loss', small)[0]).toBe(1200);
      expect(await read(id)).toEqual(everywhere(sum('fat_loss', small)));
      const note = 'Updated after a profile change (kept at a safe minimum).';
      expect((await rows(id)).pop()?.notes).toBe(note);
    });
  });

  describe('at the same moment', () => {
    it('two saves: the number is that of the profile both leave behind; the same one twice is one row', async () => {
      const id = await signedUp();
      await heldUp('UserProfile', id, [
        () => save(id, { primary_goal: 'gain' }),
        () => save(id, { current_weight: 180 }),
        () => save(id, { current_weight: 180 }),
      ]);
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain', { weight_lbs: 180 })));
      expect(await rows(id)).toHaveLength(3);
    });

    it('a save that began first and got the profile last still leaves the newest number', async () => {
      const id = await signedUp();
      const early = new Date();
      await new Promise((r) => setTimeout(r, 20));
      await save(id, { primary_goal: 'gain' });
      await save(id, { current_weight: 180 }, early);
      expect(await read(id)).toEqual(everywhere(sum('muscle_gain', { weight_lbs: 180 })));
    });

    it.each([
      ['the coach first', true],
      ['the client first', false],
    ])("a save and a coach's new target, %s: the coach's stands", async (_who, coachFirst) => {
      const id = await signedUp();
      const both = [
        () => macros.createForClient(K, id, target(2222)),
        () => save(id, form({ primary_goal: 'gain' })),
      ];
      // The client's row is held, so each insert stops between its clock and its commit.
      await heldUp('User', id, coachFirst ? both : both.reverse());
      expect(await read(id)).toEqual(everywhere([2222, 140, 180, 60]));
    });
  });
});
