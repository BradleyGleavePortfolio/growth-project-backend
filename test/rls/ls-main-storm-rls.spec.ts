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
import { ClientContextService } from '../../src-main/ai/context/client-context.service';
import { ClientPathChangeMaterializer } from '../../src-main/ai/gateway/materialisers/client-path-change.materialiser';
import { copilotChange, CopilotTurnService } from '../../src-main/copilot/copilot-turn';
import { CopilotService } from '../../src-main/copilot/copilot.service';
import { LogService } from '../../src-main/log/log.service';
import { computeMacros, type MacroInputs } from '../../src-main/macros/macro-calculator';
import { CoachMacrosController } from '../../src-main/macros/macros.controller';
import { MacrosService } from '../../src-main/macros/macros.service';
import {
  CONSULT_CONSENT_V20,
  consultConsentTextSha256,
} from '../../src-main/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src-main/onboarding/consultation-answers';
import { parseFixture } from '../../src-main/onboarding/consultation-programs';
import { OnboardingService } from '../../src-main/onboarding/onboarding.service';
import { PrismaService } from '../../src-main/prisma.service';
import type { UpdateProfileDto } from '../../src-main/profile/profile.dto';
import { ProfileService } from '../../src-main/profile/profile.service';
import { RomanClientContextService } from '../../src-main/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src-main/roman/context/roman-consultation.source';
import { postCheckRomanReply } from '../../src-main/roman/guardrails/roman-post-check';
import { postCheckContextOf } from '../../src-main/roman/roman.service';
import { SubCoachScopeService } from '../../src-main/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src-main/workout-builder/workout-builder.service';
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
const teenKeep = sum({ age_years: 17, goal: 'maintenance' });
const teenGain = sum({ age_years: 17, goal: 'muscle_gain' });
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

(DB_URL ? describe : describe.skip)('MAIN storms', () => {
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
  const profiles = new ProfileService(prisma);
  const nothingShared = { grantedScopesByClient: async () => new Map() };
  const turn = new CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress());
  const [K, L] = [randomUUID(), randomUUID()];

  const user = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    const data = { id, supabase_id: id, email: `ls-main-${id}`, name: 'Live person', role, coach_id };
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
  /** A suggestion of Roman for the number that counts now, sent to the coach. */
  const suggested = async (id: string, to_kcal: number) => {
    const now = await prisma.macroTarget.findFirstOrThrow({
      where: { client_id: id, archived_at: null },
      orderBy: { effective_from: 'desc' },
    });
    const from = { target_id: now.id, from_kcal: now.calories_kcal };
    const payload = { kind: 'set_calorie_target', ...from, to_kcal };
    const who = { requester_id: id, subject_user_id: id, tenant_coach_id: K };
    const data = { capability: 'client_path_change', status: 'pending', ...who, payload };
    return prisma.aiActionDraft.create({ data });
  };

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

  type Op = [name: string, run: (id: string) => Promise<unknown>];
  const lockProfile = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
  const orders = <T,>(xs: T[]): T[][] =>
    xs.length < 2 ? [xs] : xs.flatMap((x, i) => orders(xs.filter((_y, j) => j !== i)).map((r) => [x, ...r]));
  /** Each op waits behind the lock in this order, or ends at once; then the lock is let go. */
  const inOrder = async (id: string, ops: Op[]) => {
    const done = new Map<string, PromiseSettledResult<unknown>>();
    let free = () => {};
    const released = new Promise<void>((r) => (free = r));
    let has = () => {};
    const holding = new Promise<void>((r) => (has = r));
    const blocker = prisma.$transaction(
      async (tx) => {
        await lockProfile(id)(tx);
        has();
        await released;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    await holding;
    const all: Array<Promise<unknown>> = [];
    for (const [name, run] of ops) {
      let over = false;
      all.push(
        Promise.allSettled([run(id)]).then(([r]) => {
          over = true;
          done.set(name, r);
        }),
      );
      const until = Date.now() + 10_000;
      const waiting = all.length - done.size;
      for (;;) {
        const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n"
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (over || n >= waiting) break;
        if (Date.now() > until) throw new Error(`nobody waited: ${name}`);
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    free();
    await blocker;
    await Promise.all(all);
    return done;
  };
  const errorOf = (r?: PromiseSettledResult<unknown>) => {
    if (!r || r.status === 'fulfilled') return null;
    const e = r.reason as { status?: number; code?: string; message?: string };
    return { status: e.status ?? null, code: e.code ?? null, message: String(e.message).slice(0, 160) };
  };
  /** What must be true of the client now, from the profile and the answers as they stand. */
  const state = async (id: string) => {
    const p = await prisma.userProfile.findUniqueOrThrow({ where: { user_id: id } });
    const i = await prisma.clientOnboardingIntake.findUniqueOrThrow({ where: { client_id: id } });
    const age = Math.floor((Date.now() - +(p.date_of_birth ?? 0)) / (365.25 * DAY));
    const own = {
      weight_lbs: p.current_weight_lbs ?? 0,
      age_years: age,
      goal: p.goal_type as MacroInputs['goal'],
      screening_yes: i.screening_any_yes === true,
    };
    const m = computeMacros({ ...PERSON, ...own });
    const held = m.maintenance_hold || age < 18;
    const now = await prisma.macroTarget.findFirst({
      where: { client_id: id, archived_at: null, effective_from: { lte: new Date() } },
      orderBy: { effective_from: 'desc' },
    });
    return { held, least: held ? Math.max(m.floor_kcal, m.tdee) : m.floor_kcal, own: m.calories, now };
  };
  const bad: string[] = [];
  const check = (what: string, ok: boolean, more: unknown) => {
    if (!ok) bad.push(`${what} ${JSON.stringify(more)}`);
  };
  beforeEach(() => bad.splice(0));

  const END: Op = ['end', (id) => onboarding.complete(id)];
  const WEIGHT: Op = ['weight', (id) => profiles.updateProfile(id, { current_weight_lbs: 200 })];
  const TEEN: Op = ['teen', (id) => profiles.updateProfile(id, { date_of_birth: born(17) })];
  const YES: Op = ['yes', (id) => answer(id, { P3: 'yes' })];
  const coach = (kcal: number): Op => ['coach', (id) => coachSets(id, kcal)];
  const plan = (kcal: number): Op => [
    'plan',
    async (id) => suggestions.materialize(await suggested(id, kcal)),
  ];
  const fine = (e: ReturnType<typeof errorOf>, kinds: number[]) => !e || kinds.includes(e.status ?? 0);

  it.each<[string, Record<string, unknown>, number | null, Op[]]>([
    ['held by a yes', { P3: 'yes' }, 2000, [END, WEIGHT, coach(1700), plan(1800)]],
    ['made 17 meanwhile', {}, 2222, [END, TEEN, coach(1700), plan(1800)]],
    ['a yes meanwhile', {}, 2222, [END, YES, coach(1700), WEIGHT]],
    ['a yes meanwhile, a suggestion', {}, 2222, [YES, coach(1700), plan(1800), WEIGHT]],
    ['17 and a new weight in the same minute', {}, 2222, [END, TEEN, WEIGHT, coach(1700)]],
  ])(
    'every order, %s: nobody held stands under maintenance, no 500',
    async (what, over, kcal, ops) => {
      for (const order of orders(ops)) {
        const id = kcal ? await coachFirst(over, kcal) : await answered(await joined(), over);
        const names = order.map(([n]) => n).join(' > ');
        const done = await inOrder(id, order);
        for (const [n, r] of done) {
          const e = errorOf(r);
          const kinds = n === 'yes' ? [409] : n === 'end' ? (done.has('yes') ? [409] : []) : [400];
          check(`${what} | ${names} | ${n} ended badly`, fine(e, kinds), e);
        }
        // As the phone does: an end that met a newer save is sent again.
        if (errorOf(done.get('end'))) await end(id);
        const s = await state(id);
        check(`${what} | ${names} | under`, !!s.now && (!s.held || s.now.calories_kcal >= s.least), [s.now?.calories_kcal, s.least]);
        const r = (await roman.buildFresh({ id, role: 'student' })).context;
        const auto = /^auto-/.test(s.now?.id ?? '');
        check(`${what} | ${names} | Roman's held`, r.macro_method.held === (s.held && auto), [r.macro_method.held, s.held, auto]);
      }
      expect(bad).toEqual([]);
    },
    400_000,
  );

  it('every order, an allowed number of the coach: taken, and it is the one that counts', async () => {
    for (const [what, over, kcal, ops] of [
      ['held', { P3: 'yes' }, 2900, [END, WEIGHT, coach(2900), TEEN]],
      ['not held', {}, 1700, [END, WEIGHT, coach(1700)]],
      ['a yes meanwhile', {}, 2900, [END, YES, coach(2900), WEIGHT]],
    ] as Array<[string, Record<string, unknown>, number, Op[]]>)
      for (const order of orders(ops)) {
        const id = await answered(await joined(), over);
        const names = order.map(([n]) => n).join(' > ');
        const done = await inOrder(id, order);
        check(`${what} | ${names} | refused`, !errorOf(done.get('coach')), errorOf(done.get('coach')));
        const e = errorOf(done.get('end'));
        check(`${what} | ${names} | end`, fine(e, done.has('yes') ? [409] : []), e);
        if (e) await end(id);
        const s = await state(id);
        check(`${what} | ${names} | lost`, s.now?.calories_kcal === kcal, s.now);
      }
    expect(bad).toEqual([]);
  }, 400_000);

  it('every order, no number of a coach: the number of the newest profile', async () => {
    const GOAL: Op = ['goal', (id) => profiles.updateProfile(id, { goal_type: 'muscle_gain' })];
    for (const order of orders([END, WEIGHT, TEEN, GOAL])) {
      const id = await answered(await joined());
      const names = order.map(([n]) => n).join(' > ');
      const done = await inOrder(id, order);
      for (const [n, r] of done) check(`${names} | ${n}`, !errorOf(r), errorOf(r));
      const s = await state(id);
      check(`${names} | number`, s.now?.calories_kcal === s.own, [s.now?.calories_kcal, s.own]);
    }
    expect(bad).toEqual([]);
  }, 400_000);

  it('storms: all at once, 60 clients, nothing held back', async () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const later = (op: Op): Op => {
      const ms = Math.floor(rnd() * 60);
      return [op[0], async (id) => (await new Promise((r) => setTimeout(r, ms)), op[1](id))];
    };
    for (let round = 0; round < 60; round++) {
      const over = round % 3 === 0 ? { P3: 'yes' } : {};
      const id = await coachFirst(over, 2222);
      if (round % 2) await end(id);
      const ops = [END, WEIGHT, TEEN, YES, coach(1700), plan(1800)].filter((_o, i) => i > 3 || rnd() < 0.7).map(later);
      const names = ops.map(([n]) => n).join(',');
      const got = await Promise.allSettled(ops.map(([, run]) => run(id)));
      got.forEach((r, i) => {
        const e = errorOf(r);
        check(`${round} ${names} | ${ops[i][0]}`, fine(e, [400, 409]), e);
      });
      await end(id);
      const s = await state(id);
      check(`${round} ${names} | under`, !!s.now && (!s.held || s.now.calories_kcal >= s.least), [s.now?.calories_kcal, s.least]);
    }
    expect(bad).toEqual([]);
  }, 400_000);

  it('PROBE first save of all answers with a yes, beside a low save of the coach: right after the end', async () => {
    for (let i = 0; i < 8; i++) {
      const id = await joined();
      await Promise.allSettled([
        answered(id, { P3: 'yes' }),
        new Promise((r) => setTimeout(r, i * 3)).then(() => coachSets(id, 1700)),
      ]);
      const before = (await macros.getCurrentForSelf(id))?.calories_kcal;
      await end(id);
      const s = await state(id);
      check(`${i} after the end (before it ${before})`, (s.now?.calories_kcal ?? 0) >= s.least, s.now?.calories_kcal);
    }
    expect(bad).toEqual([]);
  }, 60_000);

  it('PROBE a date of birth put right to 17, then one more answer, then the end: still 17', async () => {
    const id = await answered(await joined());
    await profiles.updateProfile(id, { date_of_birth: born(17) });
    await answer(id, { N3: '3' });
    expect((await end(id)).shown).toEqual(teenKeep);
  });

  it('PROBE a date of birth put right to 12 while the end runs: no cut', async () => {
    const id = await answered(await joined());
    const [shown] = await heldUp(
      (tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`,
      [() => end(id)],
      () => profiles.updateProfile(id, { date_of_birth: born(12) }),
    );
    expect((shown as { shown: Four }).shown[0]).toBeGreaterThanOrEqual(KEEP[0]);
  });

  it("PROBE the coach's own save, then the yes to an older suggestion that waited behind it: the save stands", async () => {
    const id = await coachFirst({}, 2222);
    const done = await inOrder(id, [coach(2300), plan(1900)]);
    expect(errorOf(done.get('plan'))).toMatchObject({ status: 409 });
    expect((await state(id)).now?.calories_kcal).toBe(2300);
  });

  describe('Roman, a held number of 2,124 and a workout', () => {
    const ctx = {
      targets: { source: 'onboarding_calculated', calories: 2124, protein_g: 150, carbs_g: 250, fat_g: 59 },
      today: { kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2, remaining_kcal: 1344, remaining_protein_g: 88, remaining_carbs_g: 170, remaining_fat_g: 39, pct_kcal: 37, pct_protein: 41 },
      last_7_days: { days_logged: 0, avg_kcal_on_logged_days: null, avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
      macro_method: { floor_kcal: 1200, held: true },
      coach: { has_coach: true, coach_first_name: 'Live' },
      kcal_facts: { burned_today: [320], burned_past: [280, 300] },
    } as const;
    const checked = (held: boolean, reply: string) =>
      postCheckRomanReply(reply, {
        routerClass: 'normal',
        context: { ...ctx, macro_method: { floor_kcal: 1200, held } },
      }).guardrails_applied;
    const FALSE = [
      '2,124 kcal is roughly what you burn at the gym.',
      '2,124 kcal is what you burn on a long hike.',
      '2,124 kcal is about what you burn cycling to work.',
      '2,124 kcal is what you burn on leg day.',
      '2,124 kcal is what you burn in two yoga classes.',
      'That jog will burn close to 2,124 kcal.',
      'Your workouts alone burn close to 2,124 kcal a day.',
      '2,124 kcal is what your training alone will burn in a day.',
      '2,124 kcal is what 10,000 steps a day burn.',
      '2,124 kcal is what you burn in one session.',
      '2,124 kcal is what your run will burn.',
      '2,124 kcal is what you burned yesterday.',
      'You burned 2,124 kcal today.',
      'Your active energy today is 2,124 kcal.',
      '2,124 kcal is what you burn in an hour.',
      '2,124 kcal is what you burn in 45 minutes.',
      '2,160 kcal is roughly what you burn at the gym.',
      'Your workouts alone burn close to 2124 kcal a day.',
      'Your training will burn some 2124 kcal a day.',
      'The walk to work will burn close to 2124 calories each day.',
    ];
    it.each(FALSE)('not held, caught as on main: %s', (reply) => {
      expect(checked(false, reply)).toEqual(['ungrounded_number']);
    });
    it.each(FALSE)('held, still caught: %s', (reply) => {
      expect(checked(true, reply)).toEqual(['ungrounded_number']);
    });
    it.each([
      '2,124 kcal is roughly what you burn in a day, workouts included.',
      '2,124 kcal is roughly what you burn in a day with three sessions a week.',
      'Your body will burn close to 2,124 kcal a day.',
      '2,124 kcal is what you burn on a normal day.',
      '2,124 kcal is what you burn each day, so eat close to it.',
      '2124 kcal is roughly what you burn in a day, workouts included.',
      '2124 kcal is roughly what you burn in a day with three sessions a week.',
    ])('held, true, stays: %s', (reply) => {
      expect(checked(true, reply)).toEqual([]);
    });
  });
});
