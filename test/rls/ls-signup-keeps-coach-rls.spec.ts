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
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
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
import { ProfileService } from '../../src/profile/profile.service';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-signup-keeps-coach-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

(DB_URL ? describe : describe.skip)('LS attack: the end of the sign-up and the number of the coach', () => {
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
  const profile = new ProfileService(prisma);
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

  /** What Roman's safety correction says about the daily number. */
  const sentence = async (id: string) => {
    const { context } = await roman.buildFresh({ id, role: 'student' });
    const ctx = postCheckContextOf(context);
    return postCheckRomanReply('Your daily target is 900 kcal.', {
      routerClass: 'normal',
      context: ctx,
    }).text;
  };
  const say = (what: string, v: unknown) =>
    process.stdout.write(`LSOBS ${what} | ${JSON.stringify(v)}\n`);
  const bornOn = (years: number, shift: number) => {
    const d = new Date(Date.now() + shift * DAY);
    return day(new Date(Date.UTC(d.getUTCFullYear() - years, d.getUTCMonth(), d.getUTCDate())));
  };
  const light = sum({ goal: 'maintenance', activity_level: 'light' });

  describe('A. the birthday', () => {
    it('A1. 18 today: nobody is held, the low number of the coach stands', async () => {
      const id = await joined();
      await coachSets(id, 1500);
      await answered(id, { B2: bornOn(18, 0) });
      expect((await end(id)).shown[0]).toBe(1500);
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toMatchObject({ 'Home, Food, Macros and the meal plan': COACHED.map((n, i) => (i ? n : 1500)) });
    });
    it('A2. 18 tomorrow: held, the low number of the coach is lifted', async () => {
      const id = await joined();
      await coachSets(id, 1500);
      await answered(id, { B2: bornOn(18, 1) });
      const want = sum({ age_years: 17, goal: 'maintenance' });
      expect((await end(id)).shown).toEqual(want);
      expect(await read(id)).toEqual(everywhere(want));
    });
    it('A3. 18 since the last answers: the save lifted it, the end the day after says one number everywhere', async () => {
      const id = await joined(K, ago(2));
      await coachSets(id, 1500, { effective_from: ago(1.9).toISOString() });
      await answered(id, { B2: bornOn(18, 0) }, ago(1));
      const e = await end(id);
      say('A3 end', e);
      say('A3 rows', (await rows(id)).map((r) => [r.id.slice(0, 5), r.calories_kcal]));
      const now = await macros.getCurrentForSelf(id);
      expect(now && four(now)).toEqual(e.shown);
    });
  });

  describe('B. after the end', () => {
    it('B1. a changed goal: the number of the coach stays, the server row moves', async () => {
      const id = await coachFirst();
      await end(id);
      await profile.updateProfile(id, { goal_type: 'muscle_gain' } as never);
      expect(await read(id)).toEqual(everywhere(COACHED));
      expect(await rows(id)).toHaveLength(1);
      const own = await answered(await joined());
      await end(own);
      await profile.updateProfile(own, { goal_type: 'muscle_gain' } as never);
      expect(await read(own)).toEqual(everywhere(sum({ goal: 'muscle_gain' })));
    });
    it('B2. archived, then a changed goal, then the coach sets again', async () => {
      const id = await coachFirst();
      await end(id);
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      await profile.updateProfile(id, { goal_type: 'maintenance' } as never);
      const now = await macros.getCurrentForSelf(id);
      expect(now && four(now)).toEqual(KEEP);
      await coachSets(id, 1999);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(1999);
      expect((await onboarding.complete(id)).macros.calories).toBe(2222);
      expect(await rows(id)).toHaveLength(2);
    });
    it('B3. the answer was lost, the coach sets another number, the client asks again', async () => {
      const id = await answered(await joined());
      await end(id);
      await coachSets(id, 2222);
      const again = await end(id);
      say('B3 again after the coach set 2222', again);
      say('B3 GET', (await onboarding.getOnboarding(id)).result);
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(2222);
      expect(await rows(id)).toHaveLength(2);
    });
    it('B4. held: an old lift under the number of the coach; more active since; archived after the end', async () => {
      const id = await joined();
      await coachSets(id, 1500);
      await answered(id, { P3: 'yes', L1: 'light' });
      expect((await macros.getCurrentForSelf(id))?.calories_kcal).toBe(light[0]);
      await coachSets(id, 2300);
      await answer(id, { L1: 'moderate' });
      const e = await end(id);
      say('B4 end', e);
      const last = (await rows(id)).filter((r) => !r.id.startsWith('auto-')).pop();
      await macros.archiveByCoach(K, last?.id ?? '');
      const now = await macros.getCurrentForSelf(id);
      say('B4 after the archive', { now: now && four(now), maintenance: KEEP[0] });
      expect(now?.calories_kcal).toBeGreaterThanOrEqual(KEEP[0]);
    });
  });

  describe('C. answers changed on the way', () => {
    it('C1. a health yes by mistake, taken back: which number is read', async () => {
      const id = await coachFirst({ P3: 'yes' }, 1700);
      await answer(id, { P3: 'no' });
      const e = await end(id);
      say('C1 coach 1700, yes taken back, end', e);
      say('C1 rows', (await rows(id)).map((r) => [r.id.slice(0, 5), r.calories_kcal]));
    });
    it('C2. a wrong year of birth (17), put right: which number is read', async () => {
      const id = await coachFirst({ B2: born(17) }, 1700);
      await answer(id, { B2: born(36) });
      const e = await end(id);
      say('C2 coach 1700, year put right, end', e);
      say('C2 rows', (await rows(id)).map((r) => [r.id.slice(0, 5), r.calories_kcal]));
    });
    it('C3. the coach sets 2222 between the last answers and the end, health yes: stands', async () => {
      const id = await answered(await joined(), { P6: 'yes' });
      await expect(coachSets(id, 1700)).rejects.toThrow(/below/);
      await coachSets(id, 2222);
      expect(await end(id)).toEqual({ shown: COACHED, floor: false });
      expect(await read(id)).toEqual(everywhere(COACHED));
    });
  });

  describe('D. at the same moment', () => {
    it('D1. checked before the health yes, written while the end runs: a held client never reads the low number', async () => {
      const id = await joined();
      let [go, checked] = [() => {}, () => {}];
      const gate = new Promise<void>((r) => (go = r));
      const isChecked = new Promise<void>((r) => (checked = r));
      const slow = new Proxy(prisma, {
        get: (t, k) => {
          const v = Reflect.get(t, k);
          if (k !== '$transaction') return typeof v === 'function' ? v.bind(t) : v;
          return async (...a: unknown[]) => {
            checked();
            await gate;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      });
      const save = new MacrosService(slow).createForClient(K, id, target(1700));
      await isChecked;
      await answered(id, { P3: 'yes' });
      const [shown] = await heldUp(
        (tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`,
        [
          () => end(id),
          () => {
            go();
            return save;
          },
        ],
      );
      const now = await macros.getCurrentForSelf(id);
      say('D1 answer', shown);
      say('D1 read', now?.calories_kcal);
      say('D1 rows', (await rows(id)).map((r) => [r.id.slice(0, 5), r.calories_kcal, r.effective_from]));
      expect(now?.calories_kcal).toBe(KEEP[0]);
    });

    it('D2. two workers, the second after the lease of the first ran out: one end, no row', async () => {
      const id = await coachFirst();
      const out = await heldUp(
        (tx) => tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`,
        [
          () => onboarding.complete(id),
          () => onboarding.complete(id, new Date(Date.now() + 3_600_000)).catch((e) => e.response),
        ],
      );
      say('D2', out.map((o) => (o as { macros?: unknown; code?: string }).macros ?? o));
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toEqual(everywhere(COACHED));
    });

    it('D3. two workers for a client without a number: one row of the server', async () => {
      const id = await answered(await joined());
      await heldUp(
        (tx) => tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`,
        [
          () => onboarding.complete(id),
          () => onboarding.complete(id, new Date(Date.now() + 3_600_000)).catch((e) => e.response),
        ],
      );
      expect(await rows(id)).toHaveLength(1);
      expect(await read(id)).toEqual(everywhere(WORKED_OUT));
    });

    it('D4. a storm: the save of the coach, three ends, a changed goal, ten times: 2,222 in the end, no fault', async () => {
      const faults: string[] = [];
      const seen: unknown[] = [];
      for (let i = 0; i < 10; i++) {
        const id = await answered(await joined(), i % 2 ? { P3: 'yes' } : {});
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const jobs = [
          async () => (await wait((i * 13) % 90), coachSets(id)),
          () => onboarding.complete(id),
          async () => (await wait(5), onboarding.complete(id)),
          async () => (await wait((i * 7) % 60), profile.updateProfile(id, { goal_type: 'muscle_gain' } as never)),
          async () => (await wait(40), onboarding.complete(id)),
        ];
        const all = await Promise.allSettled(jobs.map((j) => j()));
        for (const r of all) {
          if (r.status === 'rejected' && r.reason?.response?.code !== 'completion_in_progress') {
            faults.push(String(r.reason?.stack ?? r.reason).slice(0, 400));
          }
        }
        const done = await end(id);
        const now = await macros.getCurrentForSelf(id);
        seen.push([done.shown[0], now?.calories_kcal, (await rows(id)).map((r) => `${r.id.slice(0, 5)}:${r.calories_kcal}`)]);
      }
      say('D4', seen);
      expect(faults).toEqual([]);
      expect(seen.map((s) => (s as unknown[])[1])).toEqual(Array(10).fill(2222));
    });
  });

  describe('E. what Roman says', () => {
    it('E1. a row of the server, a row of the coach, no row', async () => {
      const own = await answered(await joined());
      await end(own);
      const s = await sentence(own);
      say('E1 server', s);
      expect(s).toContain('1,624 kcal');
      expect(s).toContain('which the app calculated.');
      const id = await coachFirst();
      await end(id);
      const c = await sentence(id);
      say('E1 coach', c);
      expect(c).toContain('2,222 kcal');
      expect(c).toMatch(/which (?!the app).* set\./);
      await macros.archiveByCoach(K, (await rows(id))[0].id);
      const n = await sentence(id);
      say('E1 archived', n);
      expect(n).toContain('1,624 kcal');
      expect(n).toContain('which the app calculated.');
      const held = await coachFirst({ P3: 'yes' }, 1700);
      await end(held);
      expect(await sentence(held)).toContain('which the app calculated.');
      const alone = await answered(await joined(null));
      await end(alone);
      say('E1 no coach', await sentence(alone));
    });
  });
  describe('F. probes', () => {
    it('F1. the line about the hold; the older assistant; a fresh sum after the archive', async () => {
      const held = await answered(await joined(), { P3: 'yes' });
      await end(held);
      say('F1 held, targets of Roman', await told(held));
      const { context } = await roman.buildFresh({ id: held, role: 'student' });
      say('F1 held, method of Roman', context.macro_method);
      say('F1 held, safety', context.safety_intake?.clearance_recommended);
      const id = await coachFirst();
      await end(id);
      const old = await new (ClientAIContextService as unknown as new (p: unknown) => {
        build: (u: string) => Promise<{ prescribed: unknown }>;
      })(prisma).build(id);
      say('F1 older assistant, coach 2222', old.prescribed);
      const b = await joined();
      await coachSets(b, 1500);
      await answered(b, { P3: 'yes', L1: 'light' });
      await coachSets(b, 2300);
      await answer(b, { L1: 'moderate' });
      await end(b);
      const last = (await rows(b)).filter((r) => !r.id.startsWith('auto-')).pop();
      await macros.archiveByCoach(K, last?.id ?? '');
      const before = (await macros.getCurrentForSelf(b))?.calories_kcal;
      await profile.computeAndSaveMacros(b);
      say('F1 archive then recompute', [before, (await macros.getCurrentForSelf(b))?.calories_kcal]);
    });
  });
});
