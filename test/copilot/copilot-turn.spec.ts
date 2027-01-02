import { BadRequestException, ParseUUIDPipe, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthedRequest } from '../../src/auth/auth-request';
import {
  CopilotTurnService,
  copilotChange,
  copilotSection,
  splitCopilotReply,
  type CopilotFacts,
  type StoredCopilot,
} from '../../src/copilot/copilot-turn';
import { CopilotController, CopilotQuestionsQueryDto } from '../../src/copilot/copilot.controller';
import { CopilotService } from '../../src/copilot/copilot.service';
import type { LogBoxService } from '../../src/copilot/log-box.service';
import { ConsentScope, type ConsentService } from '../../src/consent/consent.service';
import type { PrismaService } from '../../src/prisma.service';
import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { ROMAN_REQUIRES_COACH } from '../../src/roman/roman-requires-coach';
import { egressWithGrants, fakeOf } from '../ai-egress/ai-egress.fakes';

// COPILOT-BE2: the numbered facts, the prompt section, the suggestion line and the client's own reads.
const NOW = new Date('2026-10-21T17:00:00Z'); // Wed 21 Oct, 10:00 in Los Angeles
const T1 = '11111111-1111-4111-8111-111111111111';
const A1 = '22222222-2222-4222-8222-222222222222';
const ALL = new Set([
  ConsentScope.FITNESS_BODY_METRICS,
  ConsentScope.FITNESS_FOOD_MACROS,
  ConsentScope.FITNESS_WORKOUTS,
]);

const CLIENT = { id: 'client-a', role: 'student', coach_id: 'coach-k' };
const ctx = fakeOf<RomanClientContext>({
  identity: { timezone: 'America/Los_Angeles', local_date: '2026-10-21', age_years: 36 },
  safety_intake: { clearance_recommended: false },
  coach: { coach_first_name: 'Alex' },
  weight_trend: {
    points: [
      { date: '2026-10-04', weight_lbs: 157.9 },
      { date: '2026-10-18', weight_lbs: 157.4 },
    ],
  },
  last_7_days: { days_logged: 6, avg_kcal_on_logged_days: 2260 },
  plan: { adherence_14d: { completed: 7, scheduled: 8 } },
  macro_method: { floor_kcal: 1500 },
});

type Assignment = {
  id: string;
  scheduled_for: Date;
  assigned_by_coach_id: string;
  snapshot: { plan_name: string } | null;
  workout_plan: { name: string };
};
const SESSION: Assignment = {
  id: A1,
  scheduled_for: new Date('2026-10-22T16:00:00Z'),
  assigned_by_coach_id: 'coach-k',
  snapshot: null,
  workout_plan: { name: 'Lower body B' },
};

function build(
  opts: {
    coach?: string | null;
    granted?: Set<string>;
    targetId?: string;
    sessions?: Assignment[];
  } = {},
) {
  const prisma = {
    user: {
      findUnique: jest.fn(async () => ({
        coach_id: opts.coach === undefined ? 'coach-k' : opts.coach,
        profile: { weight_unit: 'kg' },
      })),
    },
    macroTarget: {
      findMany: jest.fn(async () => [
        {
          id: opts.targetId ?? T1,
          coach_id: 'coach-k',
          calories_kcal: 2150,
          effective_from: new Date('2026-10-19T07:00:00Z'),
        },
        {
          id: 'old',
          coach_id: 'coach-k',
          calories_kcal: 2300,
          effective_from: new Date('2026-09-28T07:00:00Z'),
        },
      ]),
    },
    clientWorkoutAssignment: {
      findMany: jest.fn(async () => opts.sessions ?? [SESSION]),
    },
    aiActionDraft: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...data,
        decision_note: null,
        decided_at: null,
        created_at: NOW,
      })),
      findMany: jest.fn(async () => [] as unknown[]),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const consent = {
    grantedScopesByClient: jest.fn(async () => new Map([['client-a', opts.granted ?? ALL]])),
  };
  const { egress, reader } = egressWithGrants();
  return {
    prisma,
    consent,
    reader,
    svc: new CopilotTurnService(
      fakeOf<PrismaService>(prisma),
      fakeOf<ConsentService>(consent),
      egress,
    ),
  };
}

describe('CopilotTurnService.facts (CP-A-17)', () => {
  it('writes every fact from the client’s own rows, numbered, in the client’s unit and zone', async () => {
    const { svc, consent } = build();
    const f = await svc.facts('client-a', ctx, NOW);
    expect(consent.grantedScopesByClient).toHaveBeenCalledWith('coach-k', ['client-a'], [...ALL]);
    expect(f.sources).toEqual([
      {
        n: 1,
        kind: 'plan',
        id: T1,
        date: '2026-10-19',
        label: 'Target 2,150 kcal from Mon 19 Oct, set by Alex',
        detail: 'Was 2,300 kcal',
      },
      {
        n: 2,
        kind: 'check_in',
        id: null,
        date: '2026-10-18',
        label: '71.4 kg on Sun 18 Oct',
        detail: '71.6 kg on Sun 4 Oct',
      },
      {
        n: 3,
        kind: 'food_log',
        id: null,
        date: '2026-10-21',
        label: '2,260 kcal a day over the last 7 days',
        detail: '6 of 7 days logged',
      },
      {
        n: 4,
        kind: 'workout_log',
        id: null,
        date: '2026-10-21',
        label: '7 of 8 sessions done',
        detail: 'Last 14 days',
      },
    ]);
    expect(f.sessions).toEqual([
      { assignment_id: A1, workout: 'Lower body B', at: new Date('2026-10-22T16:00:00Z') },
    ]);
    expect(f.target).toEqual({ id: T1, kcal: 2150 });
  });

  // HELD-NUMBER-2: the coach's yes to less is refused for a client held for health or age.
  it.each<[string, boolean, number | null, number]>([
    ['a yes in the health questions', true, 36, 2150],
    ['17 years', false, 17, 2150],
    ['18 years', false, 18, 1500],
    ['no date of birth', false, null, 1500],
  ])('%s: nothing is suggested under the number that counts', async (_who, yes, age, least) => {
    const held = {
      ...ctx,
      identity: { ...ctx.identity, age_years: age },
      safety_intake: { ...ctx.safety_intake, clearance_recommended: yes },
    };
    const f = await build().svc.facts('client-a', held, NOW);
    const ask = (to_kcal: number) =>
      copilotChange({ kind: 'set_calorie_target', to_kcal, reason: 'r' }, f, NOW);
    expect(ask(least - 1)).toBeNull();
    expect(ask(least + 1)?.change).toMatchObject({ from_kcal: 2150, to_kcal: least + 1 });
  });

  it('a kind the client does not share with their coach never becomes a fact or a movable session', async () => {
    const { svc, prisma } = build({ granted: new Set([ConsentScope.FITNESS_FOOD_MACROS]) });
    const f = await svc.facts('client-a', ctx, NOW);
    expect(f.sources.map((s) => s.kind)).toEqual(['plan', 'food_log']);
    expect(f.sources.map((s) => s.n)).toEqual([1, 2]);
    expect(f.sessions).toEqual([]);
    expect(prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
  });

  it('with no coach nothing is shared: only the plan row', async () => {
    const { svc, consent } = build({ coach: null });
    const f = await svc.facts('client-a', ctx, NOW);
    expect(consent.grantedScopesByClient).not.toHaveBeenCalled();
    expect(f.sources.map((s) => s.kind)).toEqual(['plan']);
    expect(f.sources[0].label).toBe('Target 2,150 kcal from Mon 19 Oct');
  });

  it('an onboarding or profile target (auto-) is never "set by" the coach, though the coach id is on it', async () => {
    const { svc } = build({ targetId: `auto-${T1}` });
    const f = await svc.facts('client-a', ctx, NOW);
    expect(f.sources[0].label).toBe('Target 2,150 kcal from Mon 19 Oct');
  });

  it('CAC-NAME: a session title reaches the prompt only when its assigner allows AI, a former coach too; a failed read is no grant', async () => {
    const own = {
      ...SESSION,
      id: '33333333-3333-4333-8333-333333333333',
      assigned_by_coach_id: 'client-a',
      workout_plan: { name: 'My run' },
    };
    const old = {
      ...SESSION,
      id: '44444444-4444-4444-8444-444444444444',
      assigned_by_coach_id: 'coach-old',
      snapshot: { plan_name: 'Old coach block' },
    };
    const { svc, reader } = build({ sessions: [SESSION, old, own] });
    reader.coachesWithout.add('coach-old');
    const f = await svc.facts('client-a', ctx, NOW);
    expect(f.sessions.map((s) => s.workout)).toEqual(['Lower body B', 'Workout', 'My run']);
    expect(copilotSection(f)).not.toContain('Old coach block');
    expect(
      copilotChange({ kind: 'move_session', session: 'S2', to: '2026-10-23', reason: 'r' }, f, NOW)
        ?.change,
    ).toMatchObject({ assignment_id: old.id, workout: 'Workout' });
    reader.hasCoachAiConsent = async () => {
      throw new Error('db down');
    };
    expect((await svc.facts('client-a', ctx, NOW)).sessions.map((s) => s.workout)).toEqual([
      'Workout',
      'Workout',
      'My run',
    ]);
  });
});

const FACTS: CopilotFacts = {
  sources: [
    {
      n: 1,
      kind: 'plan',
      id: T1,
      date: '2026-10-19',
      label: 'Target 2,150 kcal from Mon 19 Oct, set by Alex',
      detail: null,
    },
    {
      n: 2,
      kind: 'workout_log',
      id: null,
      date: '2026-10-21',
      label: '7 of 8 sessions done',
      detail: 'Last 14 days',
    },
  ],
  sessions: [{ assignment_id: A1, workout: 'Lower body B', at: new Date('2026-10-22T16:00:00Z') }],
  target: { id: T1, kcal: 2150 },
  floor: 1500,
  tz: 'America/Los_Angeles',
};

describe('the Copilot prompt section and the suggestion line', () => {
  it('lists the facts and the sessions by number, never an id', () => {
    const s = copilotSection(FACTS);
    expect(s).toContain('[1] Plan: Target 2,150 kcal from Mon 19 Oct, set by Alex');
    expect(s).toContain('[2] Workout log: 7 of 8 sessions done');
    expect(s).toContain('S1: Lower body B, Thu 22 Oct (2026-10-22)');
    expect(s).not.toContain(A1);
    expect(s).not.toContain(T1);
  });

  it('takes the suggestion out of the text, closed or cut off, and drops citations of facts that do not exist', () => {
    expect(
      splitCopilotReply('Friday works [2]. See [7].\n<suggestion>{"kind":"x"}</suggestion>', FACTS),
    ).toEqual({
      text: 'Friday works [2]. See .',
      asked: { kind: 'x' },
    });
    expect(splitCopilotReply('Friday works [1].\n<suggestion>{"kind":"move_', FACTS)).toEqual({
      text: 'Friday works [1].',
      asked: null,
    });
    expect(splitCopilotReply('Ok.<suggestion>not json</suggestion>', FACTS).asked).toBeUndefined();
  });

  it('fills a move from the server’s own session: the model’s ids and times are never used', () => {
    const asked = {
      kind: 'move_session',
      session: 'S1',
      to: '2026-10-23',
      reason: 'Thursday is busy.',
      sources: [2, 1, 2, 9],
      assignment_id: 'evil',
    };
    const sources = [
      { kind: 'workout_log', id: null, date: '2026-10-21', label: '7 of 8 sessions done' },
      { kind: 'plan', id: T1, date: '2026-10-19', label: FACTS.sources[0].label },
    ];
    expect(copilotChange(asked, FACTS, NOW)).toEqual({
      reason: 'Thursday is busy.',
      change: {
        kind: 'move_session',
        assignment_id: A1,
        workout: 'Lower body B',
        from_at: '2026-10-22T16:00:00.000Z',
        to_at: '2026-10-23T16:00:00.000Z',
        sources,
      },
    });
  });

  it.each([
    ['an unknown session', { kind: 'move_session', session: 'S4', to: '2026-10-23', reason: 'r' }],
    ['the same day', { kind: 'move_session', session: 'S1', to: '2026-10-22', reason: 'r' }],
    [
      'a day outside the move window',
      { kind: 'move_session', session: 'S1', to: '2026-11-20', reason: 'r' },
    ],
    ['no reason', { kind: 'move_session', session: 'S1', to: '2026-10-23' }],
    ['a target under the floor', { kind: 'set_calorie_target', to_kcal: 1200, reason: 'r' }],
    [
      'the target the client already has',
      { kind: 'set_calorie_target', to_kcal: 2150, reason: 'r' },
    ],
    ['an unknown kind', { kind: 'delete_plan', reason: 'r' }],
  ])('offers nothing for %s', (_name, asked) => {
    expect(copilotChange(asked, FACTS, NOW)).toBeNull();
  });

  it('a new calorie target is filled from the current target row', () => {
    const sources = [{ kind: 'plan', id: T1, date: '2026-10-19', label: FACTS.sources[0].label }];
    expect(
      copilotChange(
        { kind: 'set_calorie_target', to_kcal: 2000, reason: 'Weight is flat.', sources: [1] },
        FACTS,
        NOW,
      )?.change,
    ).toEqual({
      kind: 'set_calorie_target',
      target_id: T1,
      from_kcal: 2150,
      to_kcal: 2000,
      sources,
    });
  });
});

describe('the client’s own suggestion rows', () => {
  const change = copilotChange(
    { kind: 'set_calorie_target', to_kcal: 2000, reason: 'Weight is flat.', sources: [1] },
    FACTS,
    NOW,
  )!;

  it('stores the suggestion unsent, with no tenant coach, expiring with the pending window', async () => {
    const { svc, prisma } = build();
    // The view reads the real clock, so the save uses it too: the row stays unexpired.
    const now = new Date();
    const view = await svc.saveSuggestion('d-1', 'client-a', 's-1', change, now);
    const expires_at = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const row = {
      id: 'd-1',
      capability: 'client_path_change',
      status: 'suggested',
      requester_id: 'client-a',
      subject_user_id: 'client-a',
      tenant_coach_id: null,
    };
    expect(prisma.aiActionDraft.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ...row,
        rationale: 'Weight is flat.',
        provenance: { roman_session_id: 's-1' },
        expires_at,
      }),
    });
    expect(view).toMatchObject({
      id: 'd-1',
      status: 'suggested',
      sent_at: null,
      reason: 'Weight is flat.',
    });
  });

  it('a failed write offers no suggestion instead of failing the turn', async () => {
    const { svc, prisma } = build();
    prisma.aiActionDraft.create.mockRejectedValueOnce(
      Object.assign(new Error('x'), { code: 'P2003' }),
    );
    await expect(svc.saveSuggestion('d-1', 'client-a', 's-1', change, NOW)).resolves.toBeNull();
  });

  it('deleting a chat deletes only that chat’s unsent suggestions', async () => {
    const { svc, prisma } = build();
    await svc.forgetUnsent(fakeOf<Prisma.TransactionClient>(prisma), 'client-a', 's-1');
    expect(prisma.aiActionDraft.deleteMany).toHaveBeenCalledWith({
      where: {
        capability: 'client_path_change',
        status: 'suggested',
        requester_id: 'client-a',
        provenance: { path: ['roman_session_id'], equals: 's-1' },
      },
    });
  });

  it('message views read only suggestions the caller made about themselves', async () => {
    const { svc, prisma } = build();
    prisma.aiActionDraft.findMany.mockResolvedValueOnce([
      {
        id: 'd-1',
        status: 'approved',
        payload: {},
        rationale: 'r',
        decision_note: null,
        created_at: NOW,
        decided_at: NOW,
        expires_at: NOW,
        capability: 'client_path_change',
      },
    ]);
    const stored: StoredCopilot = {
      question_id: 'q',
      sources: FACTS.sources,
      suggestion_id: 'd-1',
    };
    const views = await svc.views('client-a', [
      { id: 'm-1', copilot: stored },
      { id: 'm-2', copilot: null },
      { id: 'm-3', copilot: { sources: 'x' } },
    ]);
    expect(prisma.aiActionDraft.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['d-1'] },
        capability: 'client_path_change',
        requester_id: 'client-a',
        subject_user_id: 'client-a',
      },
    });
    expect([...views.keys()]).toEqual(['m-1']);
    expect(views.get('m-1')).toMatchObject({
      sources: FACTS.sources,
      suggestion: { id: 'd-1', status: 'approved' },
    });
  });
});

describe('CopilotService week block and past questions', () => {
  const REPLIES = [
    {
      id: 'm-2',
      session_id: 's-2',
      created_at: NOW,
      copilot: { question_id: 'q-2', sources: [], suggestion_id: 'd-1' },
    },
    {
      id: 'm-1',
      session_id: 's-1',
      created_at: NOW,
      copilot: { question_id: 'q-1', sources: [], suggestion_id: null },
    },
  ];
  const QUESTIONS = [
    { id: 'q-2', content: 'Can I move Thursday?' },
    { id: 'q-1', content: 'Why did my calories change this week?' },
  ];
  function service(targetId = T1) {
    const prisma = {
      user: {
        findUnique: jest.fn(async () => ({
          coach_id: 'coach-k',
          coach_joined_at: new Date(NOW.getTime() - 15 * 86_400_000),
          coach: { name: 'Alex Morgan' },
          notification_prefs: { timezone: 'America/Los_Angeles' },
        })),
      },
      macroTarget: {
        findMany: jest.fn(async () => [
          {
            id: targetId,
            coach_id: 'coach-k',
            calories_kcal: 2150,
            effective_from: new Date('2026-10-19T07:00:00Z'),
            notes: 'Slow week.',
          },
          { calories_kcal: 2300 },
        ]),
      },
      clientWorkoutAssignment: {
        findMany: jest.fn(async () =>
          [NOW, null, null, null].map((completed_at) => ({ completed_at, scheduled_for: NOW })),
        ),
      },
      checkIn: { findFirst: jest.fn(async () => ({ date: new Date('2026-10-18T00:00:00Z') })) },
      romanMessage: {
        findMany: jest.fn(async (a: { where: { role?: string } }) =>
          a.where.role === 'roman' ? REPLIES : QUESTIONS,
        ),
        count: jest.fn(async () => 186),
        findFirst: jest.fn(async () => ({ created_at: new Date('2025-10-02T17:00:00Z') })),
      },
      aiActionDraft: {
        findMany: jest.fn(async () => [
          { id: 'd-1', status: 'rejected', expires_at: null, created_at: NOW },
        ]),
      },
    };
    return {
      prisma,
      svc: new CopilotService(fakeOf<PrismaService>(prisma), egressWithGrants().egress),
    };
  }

  it('the week block: week n with the coach, the target and the one before, this local week’s workouts, the last check-in', async () => {
    const { svc, prisma } = service();
    await expect(svc.week('client-a', NOW)).resolves.toEqual({
      number: 3,
      coach_first_name: 'Alex',
      target: {
        kcal: 2150,
        from: new Date('2026-10-19T07:00:00Z'),
        set_by: 'Alex',
        note: 'Slow week.',
        previous_kcal: 2300,
      },
      workouts: { done: 1, total: 4 },
      last_check_in: '2026-10-18',
    });
    // Monday 19 Oct to Monday 26 Oct, local midnight to local midnight, and a day more on both sides.
    expect(prisma.clientWorkoutAssignment.findMany).toHaveBeenCalledWith({
      where: {
        client_id: 'client-a',
        scheduled_for: {
          gte: new Date('2026-10-18T07:00:00Z'),
          lt: new Date('2026-10-27T07:00:00Z'),
        },
      },
      select: { scheduled_for: true, completed_at: true },
    });
    expect(prisma.macroTarget.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ client_id: 'client-a' }) }),
    );
    expect(prisma.checkIn.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: 'client-a' } }),
    );
  });

  it('an onboarding or profile target (auto-) has no set_by and no note, though the coach id is on it', async () => {
    const { target } = await service(`auto-${T1}`).svc.week('client-a', NOW);
    expect(target).toMatchObject({ kcal: 2150, set_by: null, note: null });
  });

  it('a client with no coach is refused on every Copilot read, as on the turn', async () => {
    const { svc, prisma } = service();
    const coachless = { ...CLIENT, coach_id: null };
    const refused = { status: 403, response: { code: ROMAN_REQUIRES_COACH } };
    await expect(svc.recent(coachless)).rejects.toMatchObject(refused);
    await expect(svc.questions(coachless)).rejects.toMatchObject(refused);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.romanMessage.findMany).not.toHaveBeenCalled();
  });

  it('past questions: only the caller’s Copilot replies, their questions and outcomes, with the total and the first ask', async () => {
    const { svc, prisma } = service();
    const out = await svc.questions(CLIENT);
    const mine = {
      user_id: 'client-a',
      role: 'roman',
      copilot: { path: ['sources'], array_contains: [] },
      session: { deleted_at: null },
    };
    expect(prisma.romanMessage.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: mine, take: 21 }),
    );
    expect(prisma.romanMessage.count).toHaveBeenCalledWith({ where: mine });
    expect(prisma.romanMessage.findMany).toHaveBeenNthCalledWith(2, {
      where: { user_id: 'client-a', id: { in: ['q-2', 'q-1'] } },
      select: { id: true, content: true },
    });
    expect(prisma.aiActionDraft.findMany).toHaveBeenCalledWith({
      where: {
        capability: 'client_path_change',
        requester_id: 'client-a',
        subject_user_id: 'client-a',
        id: { in: ['d-1'] },
      },
    });
    expect(out).toEqual({
      items: [
        {
          question: 'Can I move Thursday?',
          asked_at: NOW,
          session_id: 's-2',
          message_id: 'm-2',
          outcome: 'rejected',
        },
        {
          question: 'Why did my calories change this week?',
          asked_at: NOW,
          session_id: 's-1',
          message_id: 'm-1',
          outcome: null,
        },
      ],
      total: 186,
      since: new Date('2025-10-02T17:00:00Z'),
      next_cursor: null,
    });
  });
});

describe('GET /client/copilot/questions paging: the cursor is the cuid message id the server returned', () => {
  // The app's global pipe (src/main.ts), so the query DTO is checked as it is in production.
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const parse = (value: object) =>
    pipe.transform(value, { type: 'query', metatype: CopilotQuestionsQueryDto });
  // 25 Copilot replies, newest first. RomanMessage.id is @default(cuid()), so the ids look like Prisma's: 25 characters, "c" first.
  const REPLIES = Array.from({ length: 25 }, (_, i) => ({
    id: `cm2kx7q4z${String(25 - i).padStart(4, '0')}j8f3w9d2b5t8`,
    session_id: 's-1',
    created_at: new Date(NOW.getTime() - i * 60_000),
    copilot: { question_id: `q-${i}`, sources: [], suggestion_id: null },
  }));
  type Page = { where: { role?: string }; take?: number; skip?: number; cursor?: { id: string } };
  function controller() {
    const prisma = {
      romanMessage: {
        findMany: jest.fn(async (a: Page) => {
          if (a.where.role !== 'roman') return [];
          const at = a.cursor ? REPLIES.findIndex((r) => r.id === a.cursor?.id) + (a.skip ?? 0) : 0;
          return REPLIES.slice(at, at + (a.take ?? REPLIES.length));
        }),
        count: jest.fn(async () => REPLIES.length),
        findFirst: jest.fn(async () => ({ created_at: REPLIES[REPLIES.length - 1].created_at })),
      },
      aiActionDraft: { findMany: jest.fn(async () => []) },
    };
    const svc = new CopilotService(fakeOf<PrismaService>(prisma), egressWithGrants().egress);
    return {
      prisma,
      ctl: new CopilotController(svc, fakeOf<LogBoxService>({})),
      req: fakeOf<AuthedRequest>({ user: CLIENT }),
    };
  }

  it('page 1 hands out a cuid next_cursor; sent back as ?cursor= it passes the pipe and returns page 2', async () => {
    const { ctl, req, prisma } = controller();
    const one = await ctl.questions(req, await parse({}));
    expect(one.items.map((i) => i.message_id)).toEqual(REPLIES.slice(0, 20).map((r) => r.id));
    expect(one.next_cursor).toBe(REPLIES[19].id);
    // The old ParseUUIDPipe refused exactly this value (400 on every "Show older questions").
    await expect(
      new ParseUUIDPipe().transform(String(one.next_cursor), { type: 'query' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const two = await ctl.questions(req, await parse({ cursor: one.next_cursor }));
    expect(prisma.romanMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: REPLIES[19].id }, skip: 1, take: 21 }),
    );
    expect(two.items.map((i) => i.message_id)).toEqual(REPLIES.slice(20).map((r) => r.id));
    expect(two.next_cursor).toBeNull();
    expect(two.total).toBe(25);
  });

  it('the cursor is a string of at most 64 characters: 64 passes, 65 is a 400', async () => {
    await expect(parse({ cursor: 'c'.repeat(64) })).resolves.toMatchObject({
      cursor: 'c'.repeat(64),
    });
    await expect(parse({ cursor: 'c'.repeat(65) })).rejects.toBeInstanceOf(BadRequestException);
  });
});
