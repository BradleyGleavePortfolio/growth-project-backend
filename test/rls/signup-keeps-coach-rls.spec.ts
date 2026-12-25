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
import { copilotChange, CopilotTurnService } from '../../src/copilot/copilot-turn';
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
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { postCheckContextOf } from '../../src/roman/roman.service';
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
  const profiles = new ProfileService(prisma);
  const nothingShared = { grantedScopesByClient: async () => new Map() };
  const turn = new CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress());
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

  describe('a number the coach has set', () => {
    it.each(['fat_loss', 'muscle_gain', 'maintenance'])(
      'the goal %s: each place names it after the end as before, and so does the answer of the last step',
      async (G1) => {
        const id = await coachFirst({ G1 });
        expect(await read(id)).toEqual(everywhere(COACHED));
        expect(await end(id)).toEqual({ shown: COACHED, floor: false });
        expect(await read(id)).toEqual(everywhere(COACHED));
        expect(await rows(id)).toHaveLength(1);
        expect(await told(id)).toMatchObject({ source: 'coach_set', notes: 'Eggs at breakfast.' });
      },
    );

    it('set through a suggestion of Roman: it stands as well', async () => {
      const id = await joined();
      await coachSets(id, 2000);
      await answered(id);
      await suggestions.materialize(await suggested(id, 2300));
      expect((await end(id)).shown[0]).toBe(2300);
      expect(await read(id)).toMatchObject({ "Roman's week": 2300 });
      expect(await rows(id)).toHaveLength(2);
    });

    it('ended twice, at once and again after a lost answer: the same answer, no row', async () => {
      const id = await coachFirst();
      const both = await Promise.allSettled([onboarding.complete(id), onboarding.complete(id)]);
      expect(both.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(await end(id)).toEqual({ shown: COACHED, floor: false });
      const { result } = await onboarding.getOnboarding(id);
      expect(result).toMatchObject({ macros: { calories: 2222, protein_g: 140 } });
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toEqual(everywhere(COACHED));
    });

    it('archived by the coach after the end: the client reads the number of the own answers', async () => {
      const id = await coachFirst();
      await end(id);
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      expect(await read(id)).toEqual({
        ...everywhere(WORKED_OUT),
        "Roman's week": null,
        "the coach's page": null,
      });
      expect(await told(id)).toMatchObject({ source: 'onboarding_calculated', notes: null });
    });
  });

  describe('the holds stay', () => {
    /** Answers of two days ago; the coach's number was dated ahead and counts from yesterday; the end is today. */
    const overdue = async (kcal: number, over: Record<string, unknown>) => {
      const id = await joined(K, ago(2));
      // The sex is known first: the coach's page takes 1,400 for a woman.
      await answer(id, { B1: 'female' }, ago(2));
      await coachSets(id, kcal, { effective_from: ago(-1).toISOString() });
      await answered(id, over, ago(2));
      await prisma.macroTarget.updateMany({
        where: { client_id: id },
        data: { effective_from: ago(1) },
      });
      return id;
    };
    it.each<[string, Record<string, unknown>, number, Four]>([
      ['a yes in the health questions', { P3: 'yes' }, 1700, KEEP],
      ['one kcal under maintenance', { P3: 'yes' }, KEEP[0] - 1, KEEP],
      ['17 years, to lose weight', { B2: born(17) }, 1700, teenKeep],
      ['17 years, to build muscle', { B2: born(17), G1: 'muscle_gain' }, 1700, teenGain],
      ['a man under the calorie floor', { B1: 'male' }, 1400, sum({ sex: 'male' })],
    ])("%s: the server's number goes over the coach's", async (_who, over, kcal, want) => {
      const id = await overdue(kcal, over);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(kcal);
      expect((await end(id)).shown).toEqual(want);
      expect(await read(id)).toEqual(everywhere(want));
      expect((await rows(id)).map((r) => /^auto-/.test(r.id))).toEqual([false, true]);
      expect(await told(id)).toMatchObject({ source: 'onboarding_calculated', notes: null });
    });

    it.each<[string, Record<string, unknown>, number]>([
      ['a yes in the health questions, at maintenance', { P3: 'yes' }, KEEP[0]],
      ['a yes in the health questions, over it', { P3: 'yes' }, 2500],
      ['17 years, at maintenance', { B2: born(17), G1: 'muscle_gain' }, teenKeep[0]],
      ['nobody is held, far under maintenance', {}, 1500],
      ['the server would have stopped at the floor', SMALL, 1500],
    ])("%s: the coach's number stands", async (_who, over, kcal) => {
      const id = await overdue(kcal, over);
      const n: Four = [kcal, 140, 180, 60];
      expect(await end(id)).toEqual({ shown: n, floor: false });
      expect(await read(id)).toEqual(everywhere(n));
      expect(await rows(id)).toHaveLength(1);
    });

    it('held while answering: the lift of that save and the end both say maintenance', async () => {
      const id = await coachFirst({ P3: 'yes' }, 1700);
      expect(await read(id)).toEqual(everywhere(KEEP));
      expect((await end(id)).shown).toEqual(KEEP);
      expect(await read(id)).toEqual(everywhere(KEEP));
    });
  });

  describe('what Roman reads of a held number', () => {
    const reads = (id: string) => roman.buildFresh({ id, role: 'student' });

    it.each<[string, Record<string, unknown>, boolean, boolean]>([
      ['a yes in the health questions', { P3: 'yes' }, true, false],
      ['17 years, to lose weight', { B2: born(17) }, true, false],
      [
        '17 years, to build muscle: there is no cut to take away',
        { B2: born(17), G1: 'muscle_gain' },
        false,
        false,
      ],
      ['the calorie floor alone', SMALL, false, true],
      ['nobody is held', {}, false, false],
    ])('%s', async (_who, over, held, floor_applied) => {
      const id = await answered(await joined(), over);
      await end(id);
      const { context, rendered } = await reads(id);
      expect(context.targets).toMatchObject({ source: 'onboarding_calculated', notes: null });
      expect(context.macro_method).toMatchObject({ held, floor_applied });
      expect(rendered).toContain(`"held":${held}`);
    });

    it("the coach's number over a held one is the coach's; archived, the held one counts", async () => {
      const id = await coachFirst({ P3: 'yes' }, 2500);
      await end(id);
      const { targets, macro_method } = (await reads(id)).context;
      expect(targets).toMatchObject({ source: 'coach_set', calories: 2500 });
      expect(macro_method).toMatchObject({ held: false });
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      const after = (await reads(id)).context;
      expect(after.targets).toMatchObject({ source: 'onboarding_calculated', calories: KEEP[0] });
      expect(after.macro_method).toMatchObject({ held: true });
    });

    it('18 since the number was worked out: it is still the held one', async () => {
      const id = await answered(await joined(K, ago(2)), { B2: born(18, 1) }, ago(2));
      await onboarding.complete(id, ago(2));
      const { identity, targets, macro_method } = (await reads(id)).context;
      expect(identity.age_years).toBe(18);
      expect(targets.calories).toBe(sum({ age_years: 17, goal: 'maintenance' })[0]);
      expect(macro_method).toMatchObject({ held: true });
    });

    it("18 since, and the coach's number taken away: the own number is still the held one", async () => {
      const id = await answered(await joined(K, ago(2)), { B2: born(18, 1) }, ago(2));
      await coachSets(id, 2500);
      await end(id);
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      // The end stamps the profile with the true clock; the number was worked out two days ago.
      await prisma.$executeRaw`UPDATE "UserProfile" SET "updated_at" = ${ago(2)} WHERE "user_id" = ${id}`;
      const { identity, targets, macro_method } = (await reads(id)).context;
      expect(identity.age_years).toBe(18);
      expect(targets).toMatchObject({ source: 'onboarding_calculated', calories: teenKeep[0] });
      expect(macro_method).toMatchObject({ held: true });
    });

    it('the method names both holds, and the check of the answers lets the reason through', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      await end(id);
      const { context } = await reads(id);
      const { summary } = context.macro_method;
      expect(summary).toMatch(/yes in the health questions.* under 18/);
      expect(summary).toMatch(/under 18 on the day the number was worked out/);
      // Build muscle at 17 is over maintenance: only a cut is taken away.
      expect(summary).toMatch(/under 18[^.:]* only a cut[^.:]*, a surplus stays/);
      const n = KEEP[0].toLocaleString('en-US');
      const checked = { routerClass: 'normal' as const, context: postCheckContextOf(context) };
      for (const why of [
        `Your daily target is ${n} kcal. There is no cut in it: a yes in your health questions holds it at maintenance.`,
        `${n} kcal is roughly what you burn in a day, so there is no cut in it.`,
      ]) {
        expect(postCheckRomanReply(why, checked)).toMatchObject({ text: why, rewritten: false });
      }
    });
  });

  describe('what Roman may suggest to the coach', () => {
    it.each<[string, number, Record<string, unknown>, number | null]>([
      ['a yes in the health questions', KEEP[0], { P3: 'yes' }, null],
      ['17 years, to lose weight', teenKeep[0], { B2: born(17) }, null],
      ['17 years, to build muscle', teenGain[0], { B2: born(17), G1: 'muscle_gain' }, null],
      ["the coach's number over a held one", 2500, { P3: 'yes' }, 2500],
      ['nobody is held', 1200, {}, null],
    ])(
      '%s: nothing under %i, and the yes of the coach is taken',
      async (_who, least, over, kcal) => {
        const id = kcal ? await coachFirst(over, kcal) : await answered(await joined(), over);
        await end(id);
        const facts = await turn.facts(
          id,
          (await roman.buildFresh({ id, role: 'student' })).context,
        );
        const ask = (to_kcal: number) =>
          copilotChange({ kind: 'set_calorie_target', to_kcal, reason: 'A change.' }, facts);
        expect(ask(least - 1)).toBeNull();
        expect(ask(least + 1)?.change).toMatchObject({ to_kcal: least + 1 });
        await suggestions.materialize(await suggested(id, least + 1));
        expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(least + 1);
      },
    );
  });

  describe('as before: one row of the server', () => {
    const own = async (id: string, coach: string | null = K) => {
      const before = (await rows(id)).length;
      expect(await end(id)).toEqual({ shown: WORKED_OUT, floor: false });
      expect(await read(id, coach)).toEqual(everywhere(WORKED_OUT, coach));
      const all = await rows(id);
      expect(all).toHaveLength(before + 1);
      const [auto] = all.filter((r) => four(r).join() === WORKED_OUT.join());
      expect(auto).toMatchObject({ coach_id: coach ?? id, notes: 'Set from the first answers.' });
      expect(auto.id).toMatch(/^auto-/);
      // Roman never says that the coach set it, nor hands its line on as the coach's.
      expect(await told(id)).toMatchObject({ source: 'onboarding_calculated', notes: null });
    };

    it('no target; no coach', async () => {
      await own(await answered(await joined()));
      await own(await answered(await joined(null)), null);
    });

    it("the coach's number archived before the end", async () => {
      const id = await joined();
      await macros.archiveByCoach(K, (await coachSets(id)).id);
      await own(await answered(id));
    });

    it("a number the server wrote; a client who has left the coach's", async () => {
      const id = await answered(await joined());
      const { notes: _own, ...numbers } = target(1900);
      const data = { ...numbers, id: `auto-${randomUUID()}`, coach_id: K, client_id: id };
      await prisma.macroTarget.create({ data: { ...data, effective_from: ago(1) } });
      await own(id);
      const left = await coachFirst();
      await prisma.user.update({ where: { id: left }, data: { coach_id: L } });
      await own(left, L);
    });

    it("the coach's number dated ahead: the server's today, the coach's from its day on", async () => {
      const id = await joined();
      const ahead = new Date(Date.now() + 7 * DAY);
      await coachSets(id, 2222, { effective_from: ahead.toISOString() });
      await answered(id);
      expect((await end(id)).shown).toEqual(WORKED_OUT);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(WORKED_OUT[0]);
      const then = (await copilot.week(id, new Date(+ahead + DAY))).target;
      expect(then).toMatchObject({ kcal: 2222, previous_kcal: WORKED_OUT[0] });
    });
  });

  describe('at the same moment', () => {
    it.each([
      ['the coach first', true],
      ['the end first', false],
    ])("the coach's save and the end, %s: the coach's number stands", async (_who, first) => {
      const id = await answered(await joined());
      const both = [() => coachSets(id), () => onboarding.complete(id)];
      await heldUp(
        (tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`,
        first ? both : both.reverse(),
      );
      expect(await read(id)).toEqual(everywhere(COACHED));
    });

    it.each([
      ['before the end began', true],
      ['after it began', false],
    ])(
      "a coach's save that has the profile and is dated %s: the end waits for it and names it",
      async (_when, early) => {
        const id = await answered(await joined());
        const set = (tx: Prisma.TransactionClient) => {
          const data = { ...target(2222), coach_id: K, client_id: id, effective_from: new Date() };
          return tx.macroTarget.create({ data });
        };
        const [shown] = await heldUp(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
            if (early) await set(tx);
          },
          [() => end(id)],
          early ? undefined : set,
        );
        expect(shown).toEqual({ shown: COACHED, floor: false });
        expect(await read(id)).toEqual(everywhere(COACHED));
        expect(await rows(id)).toHaveLength(1);
      },
    );

    const lockProfile = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
    const refused = {
      status: 'rejected',
      reason: {
        status: 400,
        message: `Calorie targets can't go below ${KEEP[0].toLocaleString('en-US')} for this client. Their readiness answers or age rule out a deficit.`,
      },
    };
    const lockClient = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;
    const lowSave = (service: MacrosService, id: string) =>
      service.createForClient(K, id, target(1700));
    const lowSuggestion = async (service: MacrosService, id: string) => {
      const draft = await suggested(id, 1700);
      return new ClientPathChangeMaterializer(prisma, grantAllEgress(), service).materialize(draft);
    };

    it.each([
      ["the coach's save", 'while the end runs', lowSave, true],
      ["the coach's save", 'after the end', lowSave, false],
      ['a suggestion of Roman, approved', 'while the end runs', lowSuggestion, true],
      ['a suggestion of Roman, approved', 'after the end', lowSuggestion, false],
    ])(
      'a low number begun before the health yes and written behind it, %s, %s: refused as ever, the held one counts',
      async (_who, _when, start, during) => {
        const id = await joined();
        await coachSets(id, 2000);
        let [go, begun] = [() => {}, () => {}];
        const gate = new Promise<void>((r) => (go = r));
        const hasBegun = new Promise<void>((r) => (begun = r));
        // The real save; it stops where it opens its transaction.
        const slow = new Proxy(prisma, {
          get: (db, key) => {
            const own = Reflect.get(db, key);
            if (key !== '$transaction') return typeof own === 'function' ? own.bind(db) : own;
            return async (...a: unknown[]) => {
              begun();
              await gate;
              return Reflect.apply(own, db, a);
            };
          },
        });
        const save = Promise.allSettled([start(new MacrosService(slow), id)]);
        await hasBegun;
        await answered(id, { P3: 'yes' });
        const write = () => {
          go();
          return save;
        };
        if (during) await heldUp(lockClient(id), [() => end(id)], write);
        else await end(id);
        expect(await write()).toMatchObject([refused]);
        expect(await Promise.allSettled([coachSets(id, 1700)])).toMatchObject([refused]);
        expect(await read(id)).toEqual(everywhere(KEEP));
        expect((await rows(id)).map((r) => r.calories_kcal)).not.toContain(1700);
      },
    );

    it('a low number that waits while the health yes is saved: refused as ever', async () => {
      const id = await answered(await joined());
      const [late] = await heldUp(
        lockProfile(id),
        [() => Promise.allSettled([coachSets(id, 1700)])],
        (tx) =>
          tx.clientOnboardingIntake.update({
            where: { client_id: id },
            data: { screening_any_yes: true },
          }),
      );
      expect(late).toMatchObject([refused]);
      expect(await rows(id)).toHaveLength(0);
    });

    it('a low number that stands there, dated after the end began: the hold lies over it by one millisecond', async () => {
      const id = await answered(await joined(), { P3: 'yes' });
      const data = { ...target(1700), coach_id: K, client_id: id };
      const [shown] = await heldUp(lockProfile(id), [() => end(id)], (tx) =>
        tx.macroTarget.create({ data: { ...data, effective_from: new Date() } }),
      );
      expect(shown).toEqual({ shown: KEEP, floor: false });
      expect(await read(id)).toEqual(everywhere(KEEP));
      const [low, hold] = await rows(id);
      expect([low.calories_kcal, hold.calories_kcal]).toEqual([1700, KEEP[0]]);
      expect(+hold.effective_from - +low.effective_from).toBe(1);
    });

    it.each<[string, number | null, Record<string, unknown>, UpdateProfileDto, Four]>([
      [
        "held, the coach's low number lifted before: a new weight",
        1700,
        { P3: 'yes' },
        { current_weight_lbs: 200 },
        sum({ weight_lbs: 200, goal: 'maintenance' }),
      ],
      [
        "the coach's number, a date of birth put right to 17",
        2222,
        {},
        { date_of_birth: born(17) },
        teenKeep,
      ],
      [
        'no number of the coach, a date of birth put right to 17',
        null,
        {},
        { date_of_birth: born(17) },
        teenKeep,
      ],
      [
        "nobody is held, the coach's number stands: a new weight",
        2222,
        {},
        { current_weight_lbs: 200 },
        COACHED,
      ],
    ])(
      'saved on a second device while the end runs, %s: each place and the last step name the number of the newer profile',
      async (_what, kcal, over, body, want) => {
        const id = kcal ? await coachFirst(over, kcal) : await answered(await joined(), over);
        const [shown] = await heldUp(lockClient(id), [() => end(id)], () =>
          profiles.updateProfile(id, body),
        );
        expect(await read(id)).toEqual(everywhere(want));
        expect(shown).toEqual({ shown: want, floor: false });
      },
    );

    it.each<[string, (id: string, began: Date) => Promise<unknown>, Four]>([
      [
        'a date of birth put right to 17',
        (id, began) => profiles.updateProfile(id, { date_of_birth: born(17) }, began),
        teenKeep,
      ],
      ['a yes in the health questions', (id, began) => answer(id, { P3: 'yes' }, began), KEEP],
    ])(
      "%s, begun before the coach's low save and written behind it: the hold lies over it",
      async (_what, save, want) => {
        const id = await answered(await joined());
        await end(id);
        const began = new Date();
        await new Promise((r) => setTimeout(r, 20));
        await coachSets(id, 1700);
        await save(id, began);
        expect(await read(id)).toEqual(everywhere(want));
      },
    );
  });
});
