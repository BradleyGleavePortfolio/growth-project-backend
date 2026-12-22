/**
 * NAME-SOURCE-BE, the readers: an account with no real name now holds '' in User.name, so every line
 * a client or a coach reads must still make sense. Each case runs the real service for a nameless
 * person and reads the words it sends; the same case with a real name is the control.
 */
import 'reflect-metadata';
import { AdminPtmService } from '../src/admin/ptm/admin-ptm.service';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { CoachController } from '../src/coach/coach.controller';
import { CoachService } from '../src/coach/coach.service';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import { loadHomeDay } from '../src/coach/command-center/coach-home-day';
import { CoachCodeLookupService } from '../src/coachless/coach-code-lookup.service';
import { CommunityCohortMembersService } from '../src/community/cohorts/community-cohort-members.service';
import { CommunityService } from '../src/community/community.service';
import { memberFirstName, memberFullName } from '../src/community/member-display-name';
import { CommunityCoachInboxRepository } from '../src/community/inbox/community-coach-inbox.repository';
import { CommunityPublicPreviewService } from '../src/community/public-spaces/community-public-preview.service';
import { EmailService } from '../src/email/email.service';
import type { EmailTemplateKey } from '../src/email/email.types';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import { LeaderboardService } from '../src/leaderboard/leaderboard.service';
import { MessagingService } from '../src/messaging/messaging.service';
import { DigestService } from '../src/notifications/digest.service';
import { ClientPackagesController } from '../src/packages/packages.controller';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { PtmRecomputeService } from '../src/ptm/ptm-recompute.service';
import { SchedulingAccessService } from '../src/scheduling/scheduling-access.service';
import { toSessionView } from '../src/scheduling/scheduling-session.view';
import { SubCoachesService } from '../src/sub-coaches/sub-coaches.service';
import { ProgramLibraryService } from '../src/workout-builder/program-library.service';

const stub = <T>(v: unknown): T => v as T;
const AT = new Date('2026-12-20T12:00:00Z');
type Call = (...args: unknown[]) => unknown;

/** A Prisma double: the reads named here answer as given, any other finds nothing. */
function db(given: Record<string, Record<string, Call>>): unknown {
  const none =
    (method: string): Call =>
    async () =>
      /^(findMany|groupBy)$/.test(method) ? [] : method === 'count' ? 0 : null;
  return new Proxy(given, {
    get: (_t, model: string) =>
      model === '$queryRaw'
        ? async () => []
        : new Proxy(given[model] ?? {}, { get: (m, k: string) => m[k] ?? none(k) }),
  });
}

/** Builds a service with only the dependencies its case reads. */
function make<T>(Service: new (...args: never[]) => T, ...deps: unknown[]): T {
  return new Service(...(deps as never[]));
}

const EMAIL = 'jo.smith@example.com';
const person = (name: string, over: object = {}) => ({
  ...{ id: 'cl1', name, email: EMAIL, role: 'student', coach_id: 'co1', archived_at: null },
  ...over,
});
/** Every user read answers with this one person. */
const users = (row: object) => ({
  user: { findUnique: async () => row, findFirst: async () => row, findMany: async () => [row] },
});
const pick = <T, K extends keyof T>(rows: T[], key: K): Array<T[K]> => rows.map((r) => r[key]);

async function chatPush(name: string, to: string, from: string) {
  const emit = jest.fn(async (_to: string, _payload: { senderName: string }) => undefined);
  const none = [null, null, null];
  const svc = make(MessagingService, db(users(person(name, { id: from }))), ...none, { emit });
  svc['notifyNewMessage'](to, from, 'co1', 'cl1');
  await new Promise((resolve) => setImmediate(resolve));
  return emit.mock.calls[0][1].senderName;
}

async function notices(name: string) {
  const createAlert = jest.fn(async (_alert: { message: string }) => undefined);
  const ptm = make(PtmRecomputeService, db(users(person(name))), null, null, { createAlert });
  await ptm['maybeFireRedTransitionAlert']('cl1', null, stub({ id: 'p1', risk_score: 0.9 }));

  const fanout = make(PurchaseFanoutService);
  const marker = { dripResolverMarker: { createMany: async () => ({ count: 1 }) } };
  const who = { coach_user_id: 'co1', client_user_id: 'cl1' };
  await fanout['stageCoachNewPurchaseAlert'](
    stub(db({ ...marker, ...users(person(name)) })),
    'pu1',
    { ...who, package_id: 'pk1' },
  );

  const purchase = { ...who, amount_cents: 100, currency: 'usd', moved_away_at: null };
  const state = { id: 'd1', status: 'active', entered_at: AT, purchase };
  const dunning = make(
    DunningV2Service,
    db({ dunningState: { findUnique: async () => state }, ...users(person(name)) }),
  );
  const claim = { dunningStateId: 'd1', stepIndex: 0 };
  return {
    coachPush: await chatPush(name, 'co1', 'cl1'),
    clientPush: await chatPush(name, 'cl1', 'co1'),
    riskAlert: createAlert.mock.calls[0][0].message,
    buyer: fanout['pendingCoachNewPurchaseAlerts'].get('pu1')?.buyerDisplayName,
    missedPaymentCoach: (await dunning['buildDispatchContext'](stub(claim)))?.tokens.coachName,
  };
}

async function emails(name: string) {
  const noConfig = { get: () => undefined };
  const render = (template: EmailTemplateKey, data: Record<string, unknown>) =>
    make(EmailService, db({}), noConfig).render(template, data);
  const invite = render('coach-invites-client', { coach_name: name });
  const digest = make(DigestService, db(users(person(name))), null, noConfig);
  const digestRow = async (type: 'daily' | 'weekly', template: string) => {
    const data = await digest['_buildCoachDigestData']('co1', type);
    const html = digest['_render'](template, { ...data, links: {} });
    return /<div class="client-name">([^<]*)/.exec(html)?.[1];
  };
  return {
    invite: [
      invite.subject,
      /<h1[^>]*>([^<]*)/.exec(invite.html)?.[1],
      /<p>(.*?) has invited you/.exec(invite.html)?.[1],
    ],
    // The nudge senders leave first_name out for a nameless person.
    unfinished: render('nudge-onboarding-abandoned', { first_name: name || undefined }).subject,
    quiet: render('nudge-inactive', { first_name: name || undefined }).subject,
    digest: [
      await digestRow('daily', 'digest-coach'),
      await digestRow('weekly', 'digest-coach-weekly'),
    ],
  };
}

async function community(name: string) {
  const row = { id: 'm1', cohort_id: 's1', sender_id: 'cl1', author_id: 'cl1', created_at: AT };
  const inbox = make(
    CommunityCoachInboxRepository,
    db({
      communityMessage: {
        // The second read asks which posts a coach answered: none.
        findMany: async (q) =>
          (q as { take?: number }).take ? [{ ...row, sender: person(name) }] : [],
      },
      communityPost: { findMany: async () => [{ ...row, author: person(name) }] },
    }),
  );
  const page = { cohortIds: ['s1'], limit: 5, after: null };
  const coach = { findUnique: async () => ({ id: 'co1', role: 'coach' }) };
  const board = make(CommunityService, db({ user: { ...users(person(name)).user, ...coach } }));
  Object.assign(board, { safety: { filterBlocked: async (_id: string, rows: unknown) => rows } });
  const inSpace = { id: 'cl1', name, email: EMAIL, row: null, by_link: false };
  const members = make(CommunityCohortMembersService);
  return {
    roster: members['memberView'](inSpace, true, 'student').display_name,
    message: (await inbox.unansweredMessages(page))[0].sender.name,
    post: (await inbox.unansweredPosts(page))[0].author.name,
    leaderboard: pick(await board.getLeaderboard('co1', 'week'), 'name'),
  };
}

async function clientScreens(name: string) {
  const client = person(name, { profile: null, archived_at: AT });
  // A weight up on each of three days, newest first, and no workout.
  const weighIns = [182, 181, 180].map((weight_lbs) => ({ user_id: 'cl1', date: AT, weight_lbs }));
  const coach = make(
    CoachService,
    db({ ...users(client), weightLog: { findMany: async () => weighIns } }),
    { write: async () => undefined },
  );
  const alert = { id: 'a1', client_id: 'cl1', alert_type: 'roman_crisis_reply', created_at: AT };
  const message = { id: 'm1', sender_id: 'cl1', client_id: 'cl1', body: 'Hello', created_at: AT };
  const streak = { id: 's1', user_id: 'cl1', value: 9, recorded_at: AT };
  const prisma = db({
    ...users(client),
    clientSignal: { findMany: async () => [streak] },
    coachMessage: { findMany: async () => [message] },
    coachAlert: { findMany: async () => [{ ...alert, client: { name } }] },
  });
  const board = { data: [{ user_id: 'cl1', name, bucket: 'red', last_signal_at: null }] };
  const center = make(CommandCenterService, prisma, { getRiskBoardForCoach: async () => board });
  const scope = { coachId: 'co1', ownerCoachId: 'co1', clientIds: ['cl1'], habits: ['cl1'] };
  const home = { ...scope, workouts: [], weighIns: [], needsYou: [] };
  return {
    clientList: pick(await coach.getClients('co1'), 'name'),
    archived: (await coach.archiveClient('co1', 'cl1')).name,
    summary: (await coach.getClientSummary('co1', 'cl1', undefined, 'owner')).client_name,
    alerts: (await coach.getAlerts('co1', 'owner')).map((a) => `${a.client_name}: ${a.message}`),
    attention: pick(
      (await coach.getDashboardSummary('co1', 'owner')).attention_needed,
      'client_name',
    ),
    atRisk: pick((await center.getAtRisk('co1', {})).items, 'display_name'),
    streaks: pick((await center.getWinStreaks('co1', {})).items, 'display_name'),
    inboxTab: pick((await center.getInbox('co1', {})).threads, 'client_name'),
    safetyCard: pick((await center.getActionQueue('co1', {})).items, 'message'),
    homeWins: pick(
      (await loadHomeDay(stub(prisma), home, 'America/Los_Angeles', AT)).wins.items,
      'client_name',
    ),
  };
}

async function joiningAndBooking(name: string) {
  const coach = person(name, { id: 'co1', role: 'coach' });
  const session = {
    status: 'scheduled',
    start_at: AT,
    video_url: null,
    coach,
    client: person(name),
  };
  const view = toSessionView(stub(session), stub({ id: 'co1', role: 'coach' }), AT);
  const page = make(InviteLandingService).renderValid(
    stub({ code: 'TGP-ABC', coach_name: name, deep_link_url: 'x', app_store_url: 'x', nonce: 'n' }),
  );
  return {
    invitePage: [/<h1>(.*?)<\/h1>/, /<title>.* (\S+ \S+)<\/title>/].map((re) => re.exec(page)?.[1]),
    session: [view.coach_name, view.client_name],
  };
}

const CASES: Array<[string, (name: string) => Promise<object>, object, object]> = [
  [
    'pushes and notices',
    notices,
    {
      coachPush: 'Your client',
      clientPush: 'Your coach',
      riskAlert: 'Your client crossed into the red risk band (90%).',
      buyer: 'A new client',
      missedPaymentCoach: 'your coach',
    },
    {
      coachPush: 'Sam Lee',
      clientPush: 'Sam Lee',
      riskAlert: 'Sam Lee crossed into the red risk band (90%).',
      buyer: 'Sam Lee',
      missedPaymentCoach: 'Sam Lee',
    },
  ],
  [
    'emails',
    emails,
    {
      invite: [...Array(2).fill('Your coach invited you to The Growth Project'), 'Your coach'],
      unfinished: 'Pick up where you left off',
      quiet: 'Quietly waiting for you',
      digest: ['Client', 'Client'],
    },
    {
      invite: [...Array(2).fill('Sam Lee invited you to The Growth Project'), 'Sam Lee'],
      unfinished: 'Pick up where you left off, Sam Lee',
      quiet: 'Quietly waiting for you, Sam Lee',
      digest: ['Sam', 'Sam'],
    },
  ],
  [
    'community coach views',
    community,
    { roster: 'Member', message: 'Member', post: 'Member', leaderboard: ['Member'] },
    { roster: 'Sam Lee', message: 'Sam Lee', post: 'Sam Lee', leaderboard: ['Sam Lee'] },
  ],
  [
    "the coach's client screens",
    clientScreens,
    {
      clientList: ['Client'],
      archived: 'Client',
      summary: 'Client',
      alerts: [
        'Client: Your client weight has increased 3+ consecutive days',
        'Client: Your client has not logged a workout in 5+ days',
      ],
      attention: ['Client'],
      atRisk: ['Client'],
      streaks: ['Client'],
      inboxTab: ['Client'],
      safetyCard: ['Roman sent Client a crisis safety reply. Please check in with them today.'],
      homeWins: ['Client'],
    },
    {
      clientList: ['Sam Lee'],
      archived: 'Sam Lee',
      summary: 'Sam Lee',
      alerts: [
        'Sam Lee: Sam Lee weight has increased 3+ consecutive days',
        'Sam Lee: Sam Lee has not logged a workout in 5+ days',
      ],
      attention: ['Sam Lee'],
      atRisk: ['Sam Lee'],
      streaks: ['Sam Lee'],
      inboxTab: ['Sam Lee'],
      safetyCard: ['Roman sent Sam a crisis safety reply. Please check in with them today.'],
      homeWins: ['Sam Lee'],
    },
  ],
  [
    'joining and booking',
    joiningAndBooking,
    {
      invitePage: ["Your coach's coaching", 'Your coach'],
      session: [null, null],
    },
    {
      invitePage: ["Sam Lee's coaching", 'Sam Lee'],
      session: ['Sam Lee', 'Sam Lee'],
    },
  ],
];

describe.each(CASES)('NAME-SOURCE-BE readers: %s', (_what, read, nameless, named) => {
  it('reads right for a person with no name, and never shows the address', async () => {
    const words = await read('');
    expect(words).toEqual(nameless);
    expect(JSON.stringify(words)).not.toContain('jo.smith');
  });

  it('keeps a real name as it was (control)', async () => {
    expect(await read('Sam Lee')).toEqual(named);
  });
});

// Accounts saved before this PR can still hold an address as the name. What one member reads about
// another comes from these two (the list of people to tag, the tag, the space push, search).
describe('NAME-SOURCE-BE, the name other people in a community read', () => {
  it.each([
    EMAIL,
    ` ${EMAIL} `,
    'JO.SMITH@EXAMPLE.COM',
    'x7k2p9@privaterelay.example.com',
    `Jo ${EMAIL}`,
    `<${EMAIL}>`,
    '',
    '   ',
    null,
    undefined,
  ])('no real name: %p reads "Member"', (name) => {
    expect([memberFirstName(name), memberFullName(name)]).toEqual(['Member', 'Member']);
  });

  it.each([
    ['Sam Lee', 'Sam', 'Sam Lee'],
    ['  Sam   Lee ', 'Sam', 'Sam   Lee'],
    ['Zo\u00eb Dela Cruz', 'Zo\u00eb', 'Zo\u00eb Dela Cruz'],
    ['sam@home', 'sam@home', 'sam@home'],
    ['Coach @ Peak.', 'Coach', 'Coach @ Peak.'],
    ['J.P. Lee', 'J.P.', 'J.P. Lee'],
  ])('a real name reads as before: %p', (name, first, full) => {
    expect([memberFirstName(name), memberFullName(name)]).toEqual([first, full]);
  });

  it('the coach views of a space and the leaderboard say "Member" for a saved address', async () => {
    const none = { roster: 'Member', message: 'Member', post: 'Member', leaderboard: ['Member'] };
    expect(await community(EMAIL)).toEqual(none);
  });

  it.each([
    [EMAIL, 'Member'],
    ['', 'Member'],
    ['Sam Lee', 'Sam'],
  ])('the list of people to tag, read by a member: %p', (name, shown) => {
    const inSpace = { id: 'cl1', name, email: EMAIL, row: null, by_link: false };
    const members = make(CommunityCohortMembersService);
    const view = members['memberView'](inSpace, false, 'student');
    expect([view.display_name, view.email]).toEqual([shown, null]);
  });
});

// Two reads with a derivation of their own. The page of a space link needs no sign-in, and the coach's
// other clients read the leaderboard, so an address saved before this PR must read as no name there.
describe('NAME-SOURCE-BE, a saved address on the page of a space link', () => {
  const space = { id: 's1', workspace_id: 'w1', name: 'Team', description: null, coach_id: 'co1' };
  const page = async (name: string) => {
    const coach = person(name, { id: 'co1', role: 'coach', profile: null, coach_profile: null });
    const prisma = {
      $queryRaw: async () => [space],
      user: { findUniqueOrThrow: async () => coach },
      communityMessage: { findMany: async () => [] },
      communitySpaceRead: { findMany: async () => [] },
    };
    const preview = await make(CommunityPublicPreviewService, prisma, null).find('a'.repeat(22));
    return [preview?.coach.first_name, preview?.coach.initial];
  };

  it.each([
    ['the address', EMAIL, 'Coach', 'C'],
    ['the address, padded', ` ${EMAIL} `, 'Coach', 'C'],
    ['a word and an address', `Jo ${EMAIL}`, 'Coach', 'C'],
    ['no name (as before)', '', 'Coach', 'C'],
    ['a real name (as before)', 'Sam Lee', 'Sam', 'S'],
    ['a real name with an at sign (as before)', 'sam@home Lee', 'sam@home', 'S'],
  ])('the coach card, %s', async (_what, name, first, initial) => {
    expect(await page(name)).toEqual([first, initial]);
  });
});

describe('NAME-SOURCE-BE, a saved address on GET /me/leaderboard', () => {
  const row = async (name: string, chosen: string | null) => {
    const member = { show_on_leaderboard: true, leaderboard_display_name: chosen };
    const board = make(LeaderboardService, db(users(person(name, member))));
    return pick((await board.getLeaderboard('cl1')).entries, 'displayName');
  };

  it.each([
    ['the address, none chosen', EMAIL, null, 'Member'],
    ['a word and an address, none chosen', `Jo ${EMAIL}`, null, 'Member'],
    ['a real name, an address chosen', 'Sam Lee', EMAIL, 'Sam L.'],
    ['a real name, a word and an address chosen', 'Sam Lee', `Jo ${EMAIL}`, 'Sam L.'],
    ['the address, an address chosen', EMAIL, EMAIL, 'Member'],
    ['no name, an address chosen', '', ` ${EMAIL} `, 'Member'],
    ['the address, a name chosen (as before)', EMAIL, 'JW', 'JW'],
    ['a real name, a name chosen (as before)', 'Sam Lee', 'jo@home', 'jo@home'],
    ['no name, none chosen (as before)', '', null, 'Member'],
    ['a real name, none chosen (as before)', 'Sam Lee', null, 'Sam L.'],
    ['one real word, none chosen (as before)', 'Sam', null, 'Sam'],
  ])('%s', async (_what, name, chosen, shown) => {
    expect(await row(name, chosen)).toEqual([shown]);
  });
});

// Four lists a coach reads (DECISION 7944450168). Three draw the email under the name. A program's
// history has no email line and asks "Remove X from this program?", so the email is part of X there.
describe('NAME-SOURCE-BE, a program history: GET /v1/coach/programs/:programId/assignees', () => {
  const history = async (...people: Array<{ id: string }>) => {
    const day = (id: string) => ({ client_id: id, scheduled_for: AT, completed_at: null });
    const plans = [{ assignments: people.map((p) => day(p.id)) }];
    const prisma = db({
      user: {
        findUnique: async () => ({ id: 'co1', role: 'coach', coach_id: null }),
        findMany: async () => people,
      },
      workoutProgram: {
        findFirst: async () => ({ id: 'p1' }),
        findMany: async () => [{ id: 'copy1', created_at: AT, plans }],
      },
    });
    return (await make(ProgramLibraryService, prisma).listAssignees('co1', 'p1')).items;
  };

  it.each([
    ['no name', '', `Client (${EMAIL})`],
    ['only spaces', '  ', `Client (${EMAIL})`],
    ['the address', EMAIL, `Client (${EMAIL})`],
    ['a word and an address', `Jo ${EMAIL}`, `Client (${EMAIL})`],
    ['a real name (as before)', 'Sam Lee', 'Sam Lee'],
    ['the first part of the address (as before)', 'jo.smith', 'jo.smith'],
  ])('%s', async (_what, name, shown) => {
    const at = AT.toISOString();
    expect(await history(person(name))).toEqual([
      {
        ...{ client_id: 'cl1', client_name: shown, copy_program_id: 'copy1' },
        ...{ start_date: at, end_date: at, workouts: 1, completed: 0 },
      },
    ]);
  });

  it('two people with no name do not read the same', async () => {
    const other = { id: 'cl2', email: 'ann.lee@example.com' };
    const rows = await history(person(''), person('', other));
    expect(pick(rows, 'client_name')).toEqual([`Client (${EMAIL})`, `Client (${other.email})`]);
  });
});

/** The latest risk prediction of one client, as the board reads it. */
const riskOf = (name: string) => {
  const user = { ...person(name), ptm_signals: [], ptm_outcomes_target: [] };
  const latest = { user_id: 'cl1', computed_at: AT, risk_score: 0.9, success_score: 0.1 };
  return make(
    AdminPtmService,
    db({
      ptmPrediction: {
        groupBy: async () => [{ user_id: 'cl1', _max: { computed_at: AT } }],
        findMany: async () => [{ ...latest, factors: [], user }],
      },
    }),
  );
};

const EMAIL_BELOW: Array<[string, (name: string) => Promise<Array<{ name: string }>>]> = [
  [
    'the risk board, GET /coach/clients/risk-board',
    async (name) => {
      const roster = { riskBoardClientIds: async () => ['cl1'] };
      const controller = make(CoachController, roster, null, riskOf(name));
      return (await controller.getCoachRiskBoard(stub({ user: { id: 'co1' } }), {})).data;
    },
  ],
  [
    "an assistant coach's clients, GET /sub-coaches/:id",
    async (name) => {
      const coach = person('Pat Lee', { id: 'sub1', role: 'coach', coach_profile: null });
      const rows = { findUnique: async () => coach, findMany: async () => [person(name)] };
      const team = { teamSubCoachAssignment: { findFirst: async () => ({ id: 'a1' }) } };
      const service = make(SubCoachesService, db({ user: rows, ...team }));
      return (await service.detail('co1', 'coach', 'sub1')).clients;
    },
  ],
  [
    'the people who used a code, GET /coach/invite-codes/:id/redeemers',
    async (name) => {
      const code = { id: 'inv1', coach_id: 'co1', created_at: AT, accepted_by_user_id: 'cl1' };
      const prisma = db({ inviteCode: { findUnique: async () => code }, ...users(person(name)) });
      return make(InviteCodesService, prisma).listRedeemersForCoach('co1', 'inv1');
    },
  ],
];

describe.each(EMAIL_BELOW)('NAME-SOURCE-BE, %s', (_what, read) => {
  it.each([
    ['no name', '', 'Client'],
    ['only spaces', '  ', 'Client'],
    ['the address', EMAIL, 'Client'],
    ['a word and an address', `Jo ${EMAIL}`, 'Client'],
    ['a real name (as before)', 'Sam Lee', 'Sam Lee'],
    ['the first part of the address (as before)', 'jo.smith', 'jo.smith'],
  ])('%s, the email stays in its own field', async (_who, name, shown) => {
    expect(await read(name)).toEqual([expect.objectContaining({ name: shown, email: EMAIL })]);
  });
});

it('the rows behind the risk board keep the saved name: the at-risk list reads them too', async () => {
  const saved = async (name: string) =>
    pick((await riskOf(name).getRiskBoardForCoach('co1', { clientIds: ['cl1'] })).data, 'name');
  expect([await saved(''), await saved(EMAIL)]).toEqual([[''], [EMAIL]]);
});

// The phone has its own words for a coach with no name, so these three send '' as it is. Most of its
// screens take the first word ("Message Sam"), so words from here would read "Message Your".
const COACH_READS: Array<[string, (coach: object) => Promise<string | undefined>]> = [
  [
    'the own coach, GET /v1/clients/me/coach',
    async (coach) =>
      (
        await make(ClientPackagesController, null, db(users(coach))).coachProfile(
          stub({ user: person('Jo Smith') }),
        )
      ).name,
  ],
  [
    'the coaches to book with, GET /scheduling/my-coaches',
    async (coach) =>
      (
        await make(SchedulingAccessService, db(users(coach))).listBookableCoaches(
          stub(person('Jo Smith')),
        )
      )[0]?.name,
  ],
  [
    'the coach card of a code, POST /coachless/coach-code/check and /redeem',
    async (coach) => (await make(CoachCodeLookupService, db(users(coach))).coachCard('co1'))?.name,
  ],
];

describe.each(COACH_READS)('NAME-SOURCE-BE, %s', (_what, read) => {
  it.each(['', 'Sam Lee'])("sends the saved name as it is: '%s'", async (name) => {
    expect(await read(person(name, { id: 'co1', role: 'coach' }))).toBe(name);
  });
});
