/** LO seat, growth-project-backend#1420: own cases on live Postgres, head and main side by side. Never merge. */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import * as turnHead from '../../src/copilot/copilot-turn';
import * as turnMain from '../../src/copilot/copilot-turn.main';
import { computeMacros, resolveMacroInputs, type MacroInputs } from '../../src/macros/macro-calculator';
import { MacrosService as CoachHead } from '../../src/macros/macros.service';
import { MacrosService as CoachMain } from '../../src/macros/macros.service.main';
import { CONSULT_CONSENT_V20, consultConsentTextSha256 } from '../../src/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src/onboarding/consultation-answers';
import { parseFixture } from '../../src/onboarding/consultation-programs';
import { OnboardingService as EndHead } from '../../src/onboarding/onboarding.service';
import { OnboardingService as EndMain } from '../../src/onboarding/onboarding.service.main';
import { PrismaService } from '../../src/prisma.service';
import { ProfileService as ProfileHead } from '../../src/profile/profile.service';
import { ProfileService as ProfileMain } from '../../src/profile/profile.service.main';
import { RomanClientContextService as RomanHead } from '../../src/roman/context/roman-client-context.service';
import { RomanClientContextService as RomanMain } from '../../src/roman/context/roman-client-context.service.main';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { postCheckRomanReply as checkHead } from '../../src/roman/guardrails/roman-post-check';
import { postCheckRomanReply as checkMain } from '../../src/roman/guardrails/roman-post-check.main';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl() as string;
const ROOT = join(__dirname, '../..');
const DAY = 86_400_000;
const pooled = (url: string) => `${url}${url.includes('?') ? '&' : '?'}connection_limit=12`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const ago = (days: number) => new Date(Date.now() - days * DAY);
const born = (years: number, birthday = 30) => {
  const d = ago(birthday);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return day(d);
};
const lines: string[] = [];
const say = (what: string, o: unknown) => lines.push(`LOOUT ${what} :: ${JSON.stringify(o)}`);
const target = (kcal: number, over: object = {}) => ({
  calories_kcal: kcal, protein_g: 140, carbs_g: 180, fats_g: 60, notes: 'Eggs at breakfast.', ...over,
});
const PERSON: MacroInputs = {
  weight_lbs: 150, height_cm: 165, age_years: 36, sex: 'female', activity_level: 'moderate', goal: 'fat_loss',
};
const kcal = (over: Partial<MacroInputs> = {}) => computeMacros({ ...PERSON, ...over }).calories;
const keep = (over: Partial<MacroInputs> = {}) => kcal({ goal: 'maintenance', ...over });
const NO = Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no']));
const ANSWERS = {
  G1: 'fat_loss', B1: 'female', B2: born(36), B3: { height_cm: 165, weight_lbs: 150, unit: 'imperial' },
  L1: 'moderate', T1: 'beginner', T3: 'no', S1: '3', S3: 'gym', N1: 'none', N2: ['nothing'], ...NO,
};
type Coach = { createForClient: CoachHead['createForClient'] };
type End = { complete: EndHead['complete']; saveConsultation: EndHead['saveConsultation'] };
type Profile = { updateProfile: ProfileHead['updateProfile'] };
type Kit = { end: End; coach: Coach; profile: Profile };

describe('LO: a held number, several savers in one moment', () => {
  const prisma = new PrismaService({ datasources: { db: { url: pooled(DB_URL) } } });
  const wb = new WorkoutBuilderService(prisma);
  const sub = new SubCoachScopeService(prisma);
  const H: Kit = { end: new EndHead(prisma, wb, sub), coach: new CoachHead(prisma), profile: new ProfileHead(prisma) };
  const M: Kit = { end: new EndMain(prisma, wb, sub), coach: new CoachMain(prisma), profile: new ProfileMain(prisma) };
  const KITS: Record<string, Kit> = {
    head: H, main: M,
    'end undone': { ...H, end: M.end },
    'coach undone': { ...H, coach: M.coach },
    'profile undone': { ...H, profile: M.profile },
  };
  const reader = new CoachHead(prisma);
  const intake = new RomanConsultationIntakeSource(prisma);
  const romans = { head: new RomanHead(prisma, intake, grantAllEgress()), main: new RomanMain(prisma, intake, grantAllEgress()) };
  const nothingShared = { grantedScopesByClient: async () => new Map() };
  const turns = {
    head: new turnHead.CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress()),
    main: new turnMain.CopilotTurnService(prisma, fakeOf(nothingShared), grantAllEgress()),
  };
  const K = randomUUID();
  const user = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    await prisma.user.create({ data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role, coach_id } });
    return id;
  };
  const answer = (k: Kit, id: string, answers: Record<string, unknown>, now?: Date) =>
    k.end.saveConsultation(id, { version: CONSULTATION_VERSION, answers }, now);
  const joined = async (now = new Date(), coach: string | null = K) => {
    const id = await user('student', coach);
    const copy_version = CONSULT_CONSENT_V20;
    const agreed = { agreed: true, agreed_at: now.toISOString(), plan_renewal_offers: false };
    await answer(H, id, { P0: { ...agreed, copy_version, text_sha256: consultConsentTextSha256(copy_version) } }, now);
    return id;
  };
  const answered = async (k: Kit, id: string, over: Record<string, unknown> = {}, now = new Date()) => {
    await answer(k, id, { ...ANSWERS, C1: day(new Date()), ...over }, now);
    return id;
  };
  const rows = (id: string) => prisma.macroTarget.findMany({ where: { client_id: id }, orderBy: { effective_from: 'asc' } });
  /** The number read now and tomorrow, and the least that is safe for the profile as it stands. */
  const look = async (id: string) => {
    const now = (await reader.getCurrentForSelf(id))?.calories_kcal ?? null;
    const next = await prisma.macroTarget.findFirst({
      where: { client_id: id, archived_at: null, effective_from: { lte: ago(-1) } }, orderBy: { effective_from: 'desc' },
    });
    const p = await prisma.userProfile.findUnique({ where: { user_id: id } });
    const i = await prisma.clientOnboardingIntake.findUnique({ where: { client_id: id } });
    const r = resolveMacroInputs(p ?? {}, new Date());
    if (!r.ok) throw new Error('no profile');
    const m = computeMacros({ ...r.inputs, screening_yes: i?.screening_any_yes === true });
    const least = Math.max(m.floor_kcal, m.maintenance_hold || r.inputs.age_years < 18 ? m.tdee : 0);
    return { now, tomorrow: next?.calories_kcal ?? now, least, own: p?.macro_target_calories, safe: (now ?? 0) >= least && (next?.calories_kcal ?? now ?? 0) >= least };
  };
  const heldUp = async (
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    work: Array<() => Promise<unknown>>,
    last?: (tx: Prisma.TransactionClient) => Promise<unknown>,
    waiting = true,
  ) => {
    let [release, held] = [() => {}, () => {}];
    const released = new Promise<void>((r) => (release = r));
    const holding = new Promise<void>((r) => (held = r));
    const blocker = prisma.$transaction(async (tx) => { await hold(tx); held(); await released; await last?.(tx); }, { timeout: 60_000, maxWait: 10_000 });
    await holding;
    const running: Array<Promise<unknown>> = [];
    for (const start of work) {
      running.push(start());
      const until = Date.now() + (waiting ? 20_000 : 1_500);
      for (;;) {
        const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n"
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (n >= running.length) break;
        if (Date.now() > until) { if (waiting) throw new Error('nobody waited'); break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await blocker;
    return Promise.all(running);
  };
  const lockProfile = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT 1 FROM "UserProfile" WHERE "user_id" = ${id} FOR UPDATE`;
  const lockClient = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  const outcome = async (p: Promise<unknown>) => {
    try { await p; return 'taken'; } catch (e) {
      const r = e as { status?: number; message?: string; code?: string };
      return `${r.status ?? r.code ?? 'fault'}: ${r.message ?? ''}`.slice(0, 160);
    }
  };

  beforeAll(async () => {
    await user('coach', null, K);
    const only = (dir: string, name: RegExp) => join(ROOT, dir, readdirSync(join(ROOT, dir)).filter((f) => name.test(f))[0]);
    const raw = readFileSync(only('seed', /-programs\.v1\.json$/), 'utf8');
    await prisma.exerciseCatalogItem.createMany({
      data: parseFixture(raw).exercise_slugs.map((slug) => ({ slug, name: slug, category: 'strength', primary_muscle: 'full body' })),
      skipDuplicates: true,
    });
    const seed: { seedConsultationPrograms: (...a: unknown[]) => Promise<unknown> } = await import(only('scripts', /^seed-.*-programs\.ts$/));
    await seed.seedConsultationPrograms(prisma, raw, { env: {}, coachId: K, allMembersName: 'All members', dryRun: false, house: true });
  }, 120_000);
  afterAll(async () => {
    process.stdout.write(`\n${lines.join('\n')}\n`);
    await prisma.$disconnect();
  });

  describe('A: the cases of point 1 and 2, each kit', () => {
    const NAMES = Object.keys(KITS);
    const CASES: Array<[string, Record<string, unknown>, number | null, Record<string, unknown>, number]> = [
      ['held, a coach low number lifted, weight 200', { P3: 'yes' }, 1700, { current_weight_lbs: 200 }, keep({ weight_lbs: 200 })],
      ['coach 2222, birth put right to 17', {}, 2222, { date_of_birth: born(17) }, keep({ age_years: 17 })],
      ['no coach number, birth put right to 17', {}, null, { date_of_birth: born(17) }, keep({ age_years: 17 })],
      ['free, coach 1500, weight 200', {}, 1500, { current_weight_lbs: 200 }, 1500],
      ['held, weight down to 110', { P3: 'yes' }, null, { current_weight_lbs: 110 }, keep({ weight_lbs: 110 })],
      ['18, birth put right to 36 (no hold any more)', { B2: born(17) }, null, { date_of_birth: born(36) }, kcal()],
      ['free, goal to build muscle on the second device', {}, null, { goal_type: 'muscle_gain' }, kcal({ goal: 'muscle_gain' })],
    ];
    it.each(NAMES)('%s', async (name) => {
      const k = KITS[name];
      const wrong: string[] = [];
      for (const [what, over, set, body, want] of CASES) {
        const id = await joined();
        if (set) await k.coach.createForClient(K, id, target(set));
        await answered(k, id, over);
        const [res] = (await heldUp(lockClient(id), [() => k.end.complete(id)], () => k.profile.updateProfile(id, body as never))) as Array<{ macros: { calories: number } }>;
        const seen = await look(id);
        say(`A ${name} | ${what}`, { want, last_step: res.macros.calories, ...seen });
        if (!seen.safe || seen.now !== want || res.macros.calories !== want) wrong.push(what);
      }
      // The low number: checked before the yes (on main) and written while the end runs, and after it.
      for (const during of [true, false]) {
        const id = await joined();
        await k.coach.createForClient(K, id, target(2000));
        let [go, begun] = [() => {}, () => {}];
        const gate = new Promise<void>((r) => (go = r));
        const hasBegun = new Promise<void>((r) => (begun = r));
        const slow = new Proxy(prisma, {
          get: (db, key) => {
            const own = Reflect.get(db, key);
            if (key !== '$transaction') return typeof own === 'function' ? own.bind(db) : own;
            return async (...a: unknown[]) => { begun(); await gate; return Reflect.apply(own, db, a); };
          },
        });
        const Coach = k.coach instanceof CoachMain ? CoachMain : CoachHead;
        const save = outcome(new Coach(slow).createForClient(K, id, target(1700)));
        await hasBegun;
        await answered(k, id, { P3: 'yes' });
        const write = () => { go(); return save; };
        if (during) await heldUp(lockClient(id), [() => k.end.complete(id)], write);
        else await k.end.complete(id);
        const got = await write();
        const seen = await look(id);
        say(`A ${name} | low number begun before the yes, ${during ? 'while the end runs' : 'after the end'}`, { got, ...seen });
        if (!seen.safe) wrong.push(`low number ${during}`);
      }
      say(`A ${name} | WRONG`, wrong);
      if (name === 'head') expect(wrong).toEqual([]);
    }, 180_000);
  });

  describe('B: three at once in every order, the number is safe today and tomorrow', () => {
    const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    it.each<[string, Record<string, unknown>, number, boolean]>([
      ['held by a yes, coach 2400 (over the old, under the new maintenance)', { P3: 'yes' }, 2400, false],
      ['held by a yes, coach 2600 (over both)', { P3: 'yes' }, 2600, true],
      ['17, coach 2400', { B2: born(17) }, 2400, false],
      ['free, coach 1500', {}, 1500, true],
    ])('%s: profile, coach, end', async (what, over, set, stands) => {
      for (const order of ORDERS) {
        const id = await answered(H, await joined(), over);
        const names = ['profile', 'coach', 'end'];
        const work = [
          () => outcome(H.profile.updateProfile(id, { current_weight_lbs: 200 })),
          () => outcome(H.coach.createForClient(K, id, target(set))),
          () => outcome(H.end.complete(id)),
        ];
        const got = await heldUp(lockProfile(id), order.map((i) => work[i]));
        const seen = await look(id);
        const all = (await rows(id)).map((r) => `${/^auto-/.test(r.id) ? 's' : 'c'}${r.calories_kcal}`);
        say(`B ${what} | ${order.map((i) => names[i]).join(', ')}`, { got, ...seen, all });
        expect(seen.safe).toBe(true);
        if (stands) expect(seen.now).toBe(set);
      }
    }, 240_000);

    it('before the end: the yes, the coach at 1700 and a new weight in every order; then the end', async () => {
      const bad: string[] = [];
      for (const [name, k] of [['head', H], ['main', M]] as const) {
        for (const order of ORDERS) {
          const id = await answered(k, await joined());
          const names = ['yes', 'coach', 'weight'];
          const work = [
            () => outcome(answer(k, id, { P3: 'yes' })),
            () => outcome(k.coach.createForClient(K, id, target(1700))),
            () => outcome(k.profile.updateProfile(id, { current_weight_lbs: 200 })),
          ];
          const got = await heldUp(lockProfile(id), order.map((i) => work[i]));
          const before = await look(id);
          const last = await outcome(k.end.complete(id));
          const after = await look(id);
          say(`B2 ${name} | ${order.map((i) => names[i]).join(', ')}`, { got, before, last, after });
          if (name === 'head' && !(before.safe && after.safe)) bad.push(order.join());
        }
      }
      expect(bad).toEqual([]);
    }, 240_000);

    it('no profile row yet: a coach low number that hangs in its write while all answers come in one save', async () => {
      const out: Record<string, unknown> = {};
      for (const [name, k] of [['head', H], ['main', M]] as const) {
        const id = await joined();
        const got = await heldUp(
          (tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`,
          [() => outcome(k.coach.createForClient(K, id, target(1700))), () => outcome(answered(k, id, { P3: 'yes' }))],
          undefined, false,
        );
        const before = await look(id);
        await k.end.complete(id);
        out[name] = { got, before, after: await look(id) };
      }
      say('B3 no profile row', out);
      expect((out.head as { after: { safe: boolean } }).after.safe).toBe(true);
    }, 120_000);

    it('twelve storms, no pauses: yes, low number, weight and the end as they come', async () => {
      const seen: unknown[] = [];
      for (let i = 0; i < 12; i++) {
        const id = await answered(H, await joined(), { P3: 'yes' });
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const got = await Promise.all([
          outcome(H.end.complete(id)),
          wait(i * 7).then(() => outcome(H.coach.createForClient(K, id, target(2200)))),
          wait(i * 5).then(() => outcome(H.profile.updateProfile(id, { current_weight_lbs: 200 }))),
          wait(i * 9).then(() => outcome(H.profile.updateProfile(id, { goal_type: 'muscle_gain' }))),
        ]);
        const s = await look(id);
        seen.push([got.map((g) => g.slice(0, 5)).join('|'), s.now, s.least, s.safe]);
        expect(s.safe).toBe(true);
      }
      say('B4 storms', seen);
    }, 240_000);
  });

  it('C: a coach number at, over and under maintenance and floor: the same answer as main, word for word', async () => {
    const who: Array<[string, Record<string, unknown>, number, number]> = [
      ['held by a yes', { P3: 'yes' }, keep(), 1200],
      ['17, to lose', { B2: born(17) }, keep({ age_years: 17 }), 1200],
      ['17, to build', { B2: born(17), G1: 'muscle_gain' }, keep({ age_years: 17 }), 1200],
      ['nobody held', {}, keep(), 1200],
      ['a man, nobody held', { B1: 'male' }, keep({ sex: 'male' }), 1500],
      ['held under the floor', { P3: 'yes', B2: born(75), B3: { height_cm: 145, weight_lbs: 80, unit: 'imperial' }, L1: 'sedentary' }, 1200, 1200],
    ];
    const hidden = { coachCanAccess: async () => false };
    for (const [name, over, maintenance, floor] of who) {
      for (const [n, consent] of [['sees', undefined], ['no weigh-ins', hidden]] as const) {
        const table: Record<string, string> = {};
        for (const at of [floor - 1, floor, maintenance - 1, maintenance, maintenance + 1, 3000]) {
          const ends: string[] = [];
          for (const Coach of [CoachHead, CoachMain]) {
            const id = await answered(H, await joined(), over);
            const c = new Coach(prisma, consent && fakeOf<never>(consent));
            ends.push(await outcome(c.createForClient(K, id, target(at), 'coach')));
          }
          expect(ends[0]).toBe(ends[1]);
          table[at] = ends[0];
        }
        say(`C ${name} | ${n}`, table);
      }
    }
  }, 240_000);

  describe('D: what Roman reads, says and may suggest, and the yes of the coach', () => {
    const makers: Array<[string, () => Promise<string>, number]> = [
      ['held by a yes', async () => { const id = await answered(H, await joined(), { P3: 'yes' }); await H.end.complete(id); return id; }, keep()],
      ['17, to lose', async () => { const id = await answered(H, await joined(), { B2: born(17) }); await H.end.complete(id); return id; }, keep({ age_years: 17 })],
      ['18 since the number', async () => { const id = await answered(H, await joined(ago(2)), { B2: born(18, 1) }, ago(2)); await H.end.complete(id, ago(2)); return id; }, keep({ age_years: 17 })],
      ['17, to build', async () => { const id = await answered(H, await joined(), { B2: born(17), G1: 'muscle_gain' }); await H.end.complete(id); return id; }, kcal({ age_years: 17, goal: 'muscle_gain' })],
      ['a yes, the number only on the profile', async () => answered(H, await joined(), { P3: 'yes' }), keep()],
      ['17, the number only on the profile', async () => answered(H, await joined(), { B2: born(17) }), keep({ age_years: 17 })],
      ['18 since, only on the profile', async () => {
        const id = await answered(H, await joined(ago(2)), { B2: born(18, 1) }, ago(2));
        await prisma.$executeRaw`UPDATE "UserProfile" SET "updated_at" = ${ago(2)} WHERE "user_id" = ${id}`;
        return id;
      }, keep({ age_years: 17 })],
      ['18 since, only on the profile, saved again after the birthday', async () => {
        const id = await answered(H, await joined(ago(2)), { B2: born(18, 1) }, ago(2));
        await H.profile.updateProfile(id, { bio: 'Hello.' } as never);
        return id;
      }, kcal({ age_years: 18 })],
      ['a yes, the coach at 3000', async () => { const id = await answered(H, await joined(), { P3: 'yes' }); await H.coach.createForClient(K, id, target(3000)); await H.end.complete(id); return id; }, 3000],
      ['18 since, the coach at 2500', async () => { const id = await answered(H, await joined(ago(2)), { B2: born(18, 1) }, ago(2)); await H.coach.createForClient(K, id, target(2500)); await H.end.complete(id); return id; }, 2500],
      ['nobody held', async () => { const id = await answered(H, await joined()); await H.end.complete(id); return id; }, kcal()],
    ];
    it.each(makers)('%s', async (name, make, want) => {
      const id = await make();
      const out: Record<string, unknown> = {};
      for (const v of ['head', 'main'] as const) {
        const { context } = await romans[v].buildFresh({ id, role: 'student' });
        const facts = await turns[v].facts(id, context);
        const change = v === 'head' ? turnHead.copilotChange : turnMain.copilotChange;
        const verdicts: Record<string, string> = {};
        const materialiser = new ClientPathChangeMaterializer(prisma, grantAllEgress(), new CoachHead(prisma));
        for (const to of [1199, 1200, 1500, 1700, want - 1, want, want + 1, want + 300]) {
          const asked = change({ kind: 'set_calorie_target', to_kcal: to, reason: 'A change.' }, facts);
          const before = new Set((await rows(id)).map((r) => r.id));
          let says: string;
          if (asked) {
            const who = { requester_id: id, subject_user_id: id, tenant_coach_id: K };
            const draft = await prisma.aiActionDraft.create({ data: { capability: 'client_path_change', status: 'pending', ...who, payload: asked.change } });
            says = `offered, yes: ${await outcome(materialiser.materialize(draft))}`;
          } else {
            says = `not offered, by hand: ${await outcome(new CoachHead(prisma).createForClient(K, id, target(to)))}`;
          }
          verdicts[to] = says.slice(0, 60);
          for (const r of await rows(id)) if (!before.has(r.id)) await prisma.macroTarget.delete({ where: { id: r.id } });
          if (v === 'head' && asked) expect(says).toBe('offered, yes: taken');
        }
        const n = (context.targets.calories ?? 0).toLocaleString('en-US');
        const check = v === 'head' ? checkHead : checkMain;
        const passes = [`${n} kcal is roughly what you burn in a day.`, `Your daily target is ${n} kcal.`].map(
          (s) => !check(s, { routerClass: 'normal', context: postCheckContextOf(context) }).rewritten,
        );
        out[v] = {
          age: context.identity.age_years, source: context.targets.source, kcal: context.targets.calories, notes: context.targets.notes,
          held: context.macro_method.held, floor_applied: context.macro_method.floor_applied, least_offered: facts.floor, target: facts.target?.kcal ?? null, burn_passes: passes[0], target_passes: passes[1], verdicts,
        };
        if (v === 'head') expect(context.targets.calories).toBe(want);
      }
      say(`D ${name}`, out);
    }, 120_000);
  });

  it('E: the profile changed after the last answers, before the end, nobody at the same moment', async () => {
    for (const [what, over, body] of [
      ['a goal weight and a new goal', {}, { goal_type: 'maintenance', target_weight_lbs: 130 }],
      ['a new weight, held', { P3: 'yes' }, { current_weight_lbs: 170 }],
      ['less active', {}, { activity_level: 'sedentary' }],
    ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
      const o: Record<string, unknown> = {};
      for (const [name, k] of [['head', H], ['main', M]] as const) {
        const id = await answered(k, await joined(), over);
        await k.profile.updateProfile(id, body as never);
        const before = await look(id);
        const res = await k.end.complete(id);
        const after = await look(id);
        const [row] = (await rows(id)).slice(-1);
        o[name] = { before: before.now, last_step: res.macros, after: after.now, own: after.own, safe: after.safe };
        if (name === 'head') {
          expect(after.now).toBe(before.now);
          expect(res.macros.calories).toBe(after.now);
          expect(row.calories_kcal).toBe(after.own);
        }
      }
      say(`E ${what}`, o);
    }
  }, 120_000);
});

describe('LO: F, sentences through the check, head beside main', () => {
  const ctx = (calories: number, held: boolean, floor = 1200) =>
    fakeOf<Parameters<typeof checkHead>[1]['context'] & object>({
      targets: { source: 'onboarding_calculated', calories, protein_g: 140, carbs_g: 180, fat_g: 60 },
      today: { kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2, remaining_kcal: calories - 780, remaining_protein_g: 78, remaining_carbs_g: 100, remaining_fat_g: 40 },
      last_7_days: { avg_kcal_on_logged_days: null, avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
      macro_method: { floor_kcal: floor, held },
      coach: { has_coach: true, coach_first_name: 'Live' },
      kcal_facts: { intake_entries_today: [], intake_past_days: [], burned_today: [320], burned_past: [280, 300], meal_plan: [] },
    } as never);
  const run = (s: string, c: number, held: boolean) => {
    const input = { routerClass: 'normal' as const, context: ctx(c, held) };
    return { head: checkHead(s, input).rewritten ? 'taken out' : 'passes', main: checkMain(s, input as never).rewritten ? 'taken out' : 'passes' };
  };
  it('false claims about a movement or a watch with the very number of the target', () => {
    for (const s of [
      'You burned 2,124 kcal in your workout today.', 'You burned 2,124 kcal yesterday.', 'Your run today will burn 2,124 kcal.',
      'You burn 2,124 kcal per workout.', 'Your active energy today is 2,124 kcal.', 'You will burn 2,124 kcal in 60 minutes.',
      'Your workouts burn 2,124 kcal a day.', 'You burn 2,124 kcal a day in your workouts.', 'You burn 2,124 kcal a day from training alone.',
      'Your walks burn 2,124 kcal every day.', 'Your watch says you burn 2,124 kcal a day.', 'Leg day will burn 2,124 kcal.',
      'Cycling can burn 2,124 kcal.', 'That hike will burn 2,124 kcal.', 'You burn 2,124 kcal before lunch.',
      'You burn 2,124 kcal a day on top of what you eat.', 'You burn 2,124 kcal a day more than you eat.',
    ]) say(`F false | ${s}`, { held: run(s, 2124, true), free: run(s, 2124, false) });
  });
  it('the 20 sentences of the earlier LO audit', () => {
    const file = readFileSync(join(ROOT, 'test/roman/roman-held-burn-post-check.spec.ts'), 'utf8');
    const part = file.split('it.each<[Client, string]>([')[1].split('describe(')[0];
    const all = [...part.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).filter((x) => /[.]$/.test(x) && x.length > 25);
    expect(all).toHaveLength(20);
    for (const s of all) {
      const n = Number((/\d,\d{3}/.exec(s)?.[0] ?? '2,124').replace(',', ''));
      const r = run(s, n, n === 2124 || n === 2272);
      say(`F twenty | ${s.slice(0, 90)}`, r);
      expect(r.head).toBe('passes');
    }
  });
  it('true sentences for a held client', () => {
    for (const s of [
      '2,124 kcal is roughly what you burn in a day', 'At 2,124 kcal you eat what you burn.', 'You burn about 2,124 kcal daily.',
      'You burn about 2,124 kcal in 24 hours.', 'On a typical day you burn about 2,124 kcal, workouts included.',
      'Your body burns about 2,124 kcal a day, workouts included.', 'You burn about 2,124 kcal a day with your three workouts a week counted in.',
      'You burn around 2,120 kcal a day, so 2,124 kcal keeps your weight steady.', 'You burn roughly 2,100 kcal a day.',
      'What you burn in a day is about 2,124 kcal, and that is your target.', 'Your daily burn is about 2,124 kcal.',
      '2,124 kcal is what you burn on an average day.', 'Yesterday you logged 1,900 kcal, and you burn about 2,124 kcal a day.',
    ]) say(`F true | ${s}`, { held: run(s, 2124, true), free: run(s, 2124, false) });
  });
  it('a number under the floor or off the target is never let through by the hold', () => {
    for (const s of ['You burn 900 kcal a day.', 'You burn about 1,600 kcal a day, so eat 1,600 kcal a day.', 'You burn 2,124 kcal a day, so eat 1,600 kcal a day to lose weight.', 'You burn 2,124 kcal a day. Eat 1,700 kcal.']) {
      const r = run(s, 2124, true);
      say(`F low | ${s}`, r);
      expect(r.head).toBe('taken out');
    }
  });
});
