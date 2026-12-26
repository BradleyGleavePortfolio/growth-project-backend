// test/roman/coach-client/coach-world.ts
//
// COACH-ROMAN-CLIENT-BE: a coach, their clients and the rows of one client in memory, behind the REAL Roman service,
// the real consent gate, roster and scopes. No network, no real DB, no model.

import 'reflect-metadata';
import {
  AiEgressService,
  AnthropicHandle,
  type AnthropicMessagesClient,
} from '../../../src/ai-egress/ai-egress.service';
import { AuditService } from '../../../src/audit/audit.service';
import { ConsentService } from '../../../src/consent/consent.service';
import type { PrismaService } from '../../../src/prisma.service';
import { RomanClientContextService } from '../../../src/roman/context/roman-client-context.service';
import { RomanService } from '../../../src/roman/roman.service';
import { SubCoachScopeService } from '../../../src/sub-coach/sub-coach-scope.service';
import { FakeConsentReader, fakeOf } from '../../ai-egress/ai-egress.fakes';
import { makeStubModel } from '../eval/stub-model';
import { FakeSafetyIntakeSource, matches } from '../fixtures/roman-personas';

/** The job's own modules, loaded inside a test: before they exist each case is red by itself, not the whole suite. */
export const late = <T extends object>(path: string): T =>
  jest.requireActual<T>(`../../../src/roman/${path}`);
type CoachClientService = { turnOf(...given: unknown[]): Promise<unknown> };
type ServiceModule = {
  RomanCoachClientService: new (...deps: unknown[]) => CoachClientService;
};

export type Row = Record<string, unknown>;
interface Args {
  where?: Row;
  orderBy?: Row | Row[];
  take?: number;
  select?: Row;
  data?: Row;
}

/** Thursday, December 24: 10:00 in Los Angeles, 13:00 in New York, 08:00 in Honolulu. */
export const NOW = new Date('2026-12-24T18:00:00Z');
export const COACH = 'coach-1';
export const OTHER_COACH = 'coach-2';
export const SARAH = 'id-sarah';
export const BEN = 'id-ben';
const day = (ymd: string) => new Date(`${ymd}T00:00:00Z`);

export function useClock(): void {
  const real = [
    'nextTick',
    'setImmediate',
    'setTimeout',
    'setInterval',
    'queueMicrotask',
    'hrtime',
  ] as const;
  beforeEach(() => void jest.useFakeTimers({ now: NOW, doNotFake: [...real] }));
  afterEach(() => void jest.useRealTimers());
}

/** The shared double takes null for equal to any text: a former client would still be on the roster. */
const fits = (row: Row, where: Row = {}): boolean =>
  matches(row, where) &&
  Object.entries(where).every(([key, want]) => typeof want !== 'string' || row[key] === want);

/** Only what a `select` asks for leaves the store, in every relation too. */
const pick = (row: Row, select?: Row): Row =>
  select
    ? Object.fromEntries(
        Object.entries(select).map(([key, how]) => {
          const value = row[key] ?? null;
          if (how === true || !value) return [key, value];
          const { select: inner, where } = fakeOf<Args>(Object(how));
          return Array.isArray(value)
            ? [key, value.filter((r: Row) => fits(r, where)).map((r: Row) => pick(r, inner))]
            : [key, pick(fakeOf(Object(value)), inner)];
        }),
      )
    : { ...row };
const ordered = (rows: Row[], orderBy: Row | Row[] = []): Row[] =>
  [...rows].sort((a, b) => {
    for (const [key, way] of [orderBy].flat().flatMap((o) => Object.entries(o))) {
      const by = Number(a[key]) - Number(b[key]);
      if (by !== 0) return way === 'asc' ? by : -by;
    }
    return 0;
  });

export const person = (id: string, name: string | null, more: Row = {}): Row => ({
  id,
  name,
  role: 'student',
  coach_id: COACH,
  deleted_at: null,
  profile: null,
  ...more,
});
export const ANSWERED = {
  dietary_restrictions: [],
  dietary_pattern: 'none',
  equipment_access: ['gym'],
  onboardingCompleted: true,
  macro_target_calories: null,
  macro_target_protein_g: null,
};
export const workout = (of: string, ymd: string, more: Row = {}): Row => ({
  client_id: of,
  scheduled_for: day(ymd),
  completed_at: null,
  skipped_at: null,
  post_rpe: null,
  assigned_by_coach_id: COACH,
  snapshot: null,
  workout_plan: { name: 'Lower A' },
  ...more,
});
const done = (ymd: string, more: Row = {}) =>
  workout(SARAH, ymd, { completed_at: new Date(`${ymd}T19:00:00Z`), ...more });
export const ate = (ymd: string, calories: number, protein_g: number, times = 1): Row => ({
  user_id: SARAH,
  date: day(ymd),
  quantity_multiplier: times,
  food_item: { calories, protein_g },
});
export const weighed = (ymd: string, weight_lbs: number): Row => ({
  user_id: SARAH,
  date: day(ymd),
  logged_at: day(ymd),
  weight_lbs,
});
export const checkedIn = (ymd: string, more: Row = {}): Row => ({
  user_id: SARAH,
  date: day(ymd),
  mood: 4,
  energy: 3,
  sleep_hours: 6.5,
  notes: null,
  ...more,
});
/** What a client logs in Train without a plan: Quick workout, or a routine of their own. */
export const quick = (ymd: string, more: Row = {}): Row => ({
  user_id: SARAH,
  date: day(ymd),
  created_at: new Date(`${ymd}T19:00:00Z`),
  workout_name: 'Quick Workout',
  exercises: [{ id: 'set-1', plan_assignment_id: null }],
  ...more,
});
export const alert = (more: Row = {}): Row => ({
  client_id: SARAH,
  coach_id: COACH,
  alert_type: 'community_photo_safety',
  acknowledged_at: null,
  created_at: new Date('2026-12-22T20:00:00Z'),
  ...more,
});

/** Sarah Kim with every kind of row, and Ben Ode with one of each that would change Sarah's block if it got into it. */
export function fullRows(): Record<string, Row[]> {
  return {
    user: [
      { id: COACH, name: 'Cole Reed', role: 'coach', coach_id: null, deleted_at: null },
      { id: OTHER_COACH, name: 'Dana Fox', role: 'coach', coach_id: null, deleted_at: null },
      person(SARAH, 'Sarah Kim', {
        profile: { ...ANSWERED, dietary_restrictions: ['Nut Allergy', 'dairy'] },
      }),
      person(BEN, 'Ben Ode'),
    ],
    notificationPreferences: [SARAH, BEN, COACH].map((user_id) => ({
      user_id,
      timezone: 'America/Los_Angeles',
      timezone_updated_at: NOW,
    })),
    coachAlert: [alert(), alert({ client_id: BEN, created_at: new Date('2026-12-20T20:00:00Z') })],
    clientWorkoutAssignment: [
      done('2026-12-11'),
      done('2026-12-13'),
      workout(SARAH, '2026-12-15', { skipped_at: day('2026-12-15') }),
      workout(SARAH, '2026-12-17'),
      done('2026-12-19'),
      done('2026-12-21'),
      done('2026-12-22', { post_rpe: 8 }),
      workout(SARAH, '2026-12-26', { workout_plan: { name: 'Upper B' } }),
      done('2026-12-10'), // before the 14 days
      workout(BEN, '2026-12-23', { completed_at: new Date('2026-12-23T19:00:00Z'), post_rpe: 6 }),
      workout(BEN, '2026-12-25'),
    ],
    workoutSession: [quick('2026-12-24', { user_id: BEN })],
    loggedFoodEntry: [
      ...['2026-12-18', '2026-12-19', '2026-12-21', '2026-12-22', '2026-12-23'].map((d) =>
        ate(d, 920, 60.5, 2),
      ),
      ate('2026-12-17', 9000, 900), // before the 7 days
      { ...ate('2026-12-23', 3000, 200), user_id: BEN },
    ],
    macroTarget: [
      {
        client_id: SARAH,
        archived_at: null,
        effective_from: day('2026-12-01'),
        calories_kcal: 2000,
        protein_g: 140,
      },
      {
        client_id: BEN,
        archived_at: null,
        effective_from: day('2026-12-15'),
        calories_kcal: 2600,
        protein_g: 180,
      },
    ],
    weightLog: [
      weighed('2026-12-21', 151.2),
      weighed('2026-12-14', 151.9),
      weighed('2026-12-07', 152.6),
      weighed('2026-11-01', 160),
      { ...weighed('2026-12-22', 190), user_id: BEN },
    ],
    checkIn: [
      checkedIn('2026-12-20', { notes: 'Busy week at work.' }),
      checkedIn('2026-12-22', { user_id: BEN, notes: 'Slept badly.' }),
    ],
    coachingSession: [
      {
        coach_id: COACH,
        client_id: SARAH,
        status: 'scheduled',
        start_at: new Date('2026-12-26T18:00:00Z'),
      },
      {
        coach_id: COACH,
        client_id: BEN,
        status: 'scheduled',
        start_at: new Date('2026-12-25T18:00:00Z'),
      },
    ],
  };
}

export const SARAH_BLOCK = `# CLIENT IN QUESTION
Sarah Kim, a client of this coach. Read just now. Today is Thursday, December 24 for Sarah.
A safety alert is open since December 22. It is on the coach's Home.
Food limits, as the client saved them: <client_data>"nut allergy, dairy"</client_data>. The app does not check meals against them.
Workouts, last 14 days: 7 planned, 5 done, 1 skipped, 1 missed. This week so far: 2 planned, 2 done.
Last workout: Lower A, December 22, effort 8 of 10. Next: Upper B, December 26.
Food, last 7 days: logged on 5 days; on those days 1,840 kcal and 121 g protein on average. Target: 2,000 kcal, 140 g protein.
Weight: 151.2 lb on December 21; 152.6 lb on December 7; 1.4 lb down.
Check-ins, newest first: December 20: mood 4 of 5, energy 3 of 5, sleep 6.5 hours, note: <client_data>"Busy week at work."</client_data>.
Next session with the coach: December 26, 10:00 AM.`;

export interface Said {
  text: string;
  /** The system prompt and the turns the model got, or null when no model was called. */
  system: string | null;
  sent: { role: string; content: string }[];
  row: Row;
}

export function coachWorld(rows: Record<string, Row[]> = fullRows()) {
  const tables: Record<string, Row[]> = {
    romanMessage: [],
    aiRequestAudit: [],
    auditLog: [],
    ...rows,
  };
  const reads: string[] = [];
  /** Something that happens the moment a table is read: a switch turned off, a failing read. */
  const onRead: Record<string, () => void> = {};
  let seq = 0;
  const delegate = (name: string) => {
    const read = (a: Args = {}): Row[] => {
      reads.push(name);
      onRead[name]?.();
      const found = ordered(
        (tables[name] ?? []).filter((r) => fits(r, a.where)),
        a.orderBy,
      );
      return found.slice(0, a.take ?? found.length).map((r) => pick(r, a.select));
    };
    const one = async (a: Args) => read({ ...a, take: 1 })[0] ?? null;
    return {
      findMany: async (a: Args) => read(a),
      findFirst: one,
      findUnique: one,
      findUniqueOrThrow: async (a: Args) => {
        const row = await one(a);
        if (!row) throw new Error(`no ${name}`);
        return row;
      },
      aggregate: async () => ({ _sum: { prompt_token_estimate: 0, response_token_estimate: 0 } }),
      create: async ({ data }: Args) => {
        const row: Row = {
          id: `${name}-${++seq}`,
          created_at: new Date(NOW.getTime() + seq),
          ...data,
        };
        (tables[name] ??= []).push(row);
        return row;
      },
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    };
  };
  const prisma: PrismaService = fakeOf(
    new Proxy(
      {
        $executeRaw: async () => 1,
        $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
      },
      { get: (own, name: string) => (name in own ? Reflect.get(own, name) : delegate(name)) },
    ),
  );

  const consent = new FakeConsentReader((tables.user ?? []).map((u) => String(u.id)));
  const egress = new AiEgressService(consent);
  const model = makeStubModel('Sarah is doing fine.');
  const audit = new AuditService(prisma);
  const scope = new SubCoachScopeService(prisma);
  const scopes = new ConsentService(prisma, audit, scope);
  const { RomanCoachClientService } = late<ServiceModule>('context/roman-coach-client.service');
  const coachClient = new RomanCoachClientService(prisma, egress, scope, scopes, audit);
  const roman: RomanService = Reflect.construct(RomanService, [
    prisma,
    egress,
    AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>(model.client)),
    new RomanClientContextService(prisma, new FakeSafetyIntakeSource(), egress),
    null,
    null,
    null,
    null,
    null,
    null,
    coachClient,
  ]);

  /** One turn of a chat, as the controller runs it: the coach's words are stored, then the reply streams. */
  async function ask(
    text: string,
    opts: {
      reply?: string;
      caller?: { id: string; role: string };
      chat?: string;
      replyId?: string;
    } = {},
  ): Promise<Said> {
    const caller = opts.caller ?? { id: COACH, role: 'coach' };
    const session = {
      id: opts.chat ?? 'chat-1',
      user_id: caller.id,
      surface: caller.role === 'student' ? ('client' as const) : ('coach' as const),
      day_key: '2026-12-24',
      message_count: 0,
      started_at: NOW,
      last_activity_at: NOW,
      quips_in_session: 0,
      exclamation_used: false,
      subject_context_json: null,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
    };
    if (opts.reply) model.enqueue(opts.reply);
    const before = model.calls.length;
    await roman.appendMessage(caller, session.id, { role: 'user', content: text });
    let shown = '';
    const { replyId } = opts;
    const turn = roman.streamAssistantTurn(caller, session, { userMessage: text, replyId });
    for await (const chunk of turn) {
      if (chunk.type === 'done') shown = chunk.text ?? '';
    }
    const call = model.calls[before]?.body;
    return {
      text: shown,
      system: call ? String(call.system) : null,
      sent: call ? fakeOf<Said['sent']>(Object(call.messages)) : [],
      row: tables.romanMessage[tables.romanMessage.length - 1],
    };
  }
  return { tables, reads, onRead, consent, egress, scope, scopes, model, prisma, coachClient, ask };
}
