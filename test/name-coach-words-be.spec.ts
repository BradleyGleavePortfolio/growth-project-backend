/**
 * NAME-SOURCE-BE, FIX ROUND 1 (DECISION 7947519213): where a coach, or the assistant coach given
 * that client, reads a client's name and the same row does not show the email, a client with no
 * name reads "Client (the client's email)", so two of them can be told apart. Each case runs the
 * real service for one client and reads the words the coach gets (a program's history, which had
 * them first, is in name-source-readers-be.spec.ts). The last part is who never reads
 * the email: another client, a space member, a guest, a lock screen, another coach, and an
 * assistant coach without that client.
 */
import 'reflect-metadata';
import { CoachMoneyService, MONEY_CSV_COLUMNS } from '../src/coach-money/coach-money.service';
import { CoachService } from '../src/coach/coach.service';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import { loadHomeDay } from '../src/coach/command-center/coach-home-day';
import { DunningEscalationClassifier } from '../src/checkout/dunning-v2/dunning-escalation.classifier';
import { DunningV2Dispatcher } from '../src/checkout/dunning-v2/dunning-v2.dispatcher';
import { DunningV2Renderer } from '../src/checkout/dunning-v2/dunning-v2.renderer';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { clientForCoach, personName } from '../src/common/person-name';
import { EmailService } from '../src/email/email.service';
import type { EmailTemplateKey } from '../src/email/email.types';
import { MessagingInboxService } from '../src/messaging/messaging-inbox.service';
import { DigestService } from '../src/notifications/digest.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { lockScreenCopy } from '../src/notifications/push/lock-screen-copy';
import { PtmRecomputeService } from '../src/ptm/ptm-recompute.service';
import { SchedulingCoachBookingService } from '../src/scheduling/scheduling-coach-booking.service';
import { SchedulingCoachCalendarService } from '../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { findMany } from './support/money-read-double';
import { AT, db, EMAIL, make, person, pick, stub, users } from './support/name-doubles';
import { StatefulPrisma } from './support/stateful-prisma';

const SHOWN = `Client (${EMAIL})`;
/** What a saved name can hold that is no real name. */
const NO_NAME = ['', '  ', EMAIL, `Jo ${EMAIL}`];

// ── What the coach reads ──────────────────────────────────────────────────

/** The coach's client screens, home, queue and at-risk list. */
async function screens(name: string) {
  const client = person(name, { profile: null, archived_at: AT });
  // A weight up on each of three days, newest first, and no workout.
  const weighIns = [182, 181, 180].map((weight_lbs) => ({ user_id: 'cl1', date: AT, weight_lbs }));
  const coach = make(
    CoachService,
    db({ ...users(client), weightLog: { findMany: async () => weighIns } }),
    { write: async () => undefined },
  );
  const alert = { id: 'a1', client_id: 'cl1', created_at: AT, message: 'stored', client };
  const queue = [
    ...['roman_urgent_reply', 'roman_eating_disorder_reply', 'roman_crisis_reply'],
    'community_text_safety',
  ].map((alert_type) => ({ ...alert, alert_type, acknowledged_at: null }));
  const message = { id: 'm1', sender_id: 'cl1', client_id: 'cl1', body: 'Hello', created_at: AT };
  const streak = { id: 's1', user_id: 'cl1', value: 9, recorded_at: AT };
  const prisma = db({
    ...users(client),
    clientSignal: { findMany: async () => [streak] },
    coachMessage: { findMany: async () => [message] },
    coachAlert: { findMany: async () => queue, findFirst: async () => queue[2] },
  });
  const risk = { user_id: 'cl1', name, email: EMAIL, bucket: 'red', last_signal_at: null };
  const board = { getRiskBoardForCoach: async () => ({ data: [risk] }) };
  const center = make(CommandCenterService, prisma, board);
  const scope = { coachId: 'co1', ownerCoachId: 'co1', clientIds: ['cl1'], habits: ['cl1'] };
  const home = { ...scope, workouts: [], weighIns: [], needsYou: [] };
  const alerts = await coach.getAlerts('co1', 'owner');
  const cards = (await center.getActionQueue('co1', {})).items;
  return {
    clientList: (await coach.getClients('co1'))[0].name,
    archived: (await coach.archiveClient('co1', 'cl1')).name,
    summary: (await coach.getClientSummary('co1', 'cl1', undefined, 'owner')).client_name,
    weightAlert: alerts[0].client_name,
    workoutAlert: alerts[1].client_name,
    attention: (await coach.getDashboardSummary('co1', 'owner')).attention_needed[0].client_name,
    atRisk: (await center.getAtRisk('co1', {})).items[0].display_name,
    streak: (await center.getWinStreaks('co1', {})).items[0].display_name,
    inboxTab: (await center.getInbox('co1', {})).threads[0].client_name,
    queueRow: cards[0].client_name,
    homeWin: (await loadHomeDay(stub(prisma), home, 'America/Los_Angeles', AT)).wins.items[0]
      .client_name,
    alertLines: pick(alerts, 'message'),
    safetyCards: pick(cards, 'message'),
    safetyCard: (await center.getSafetyAlert('a1', 'co1')).message,
  };
}
const screen =
  (key: Exclude<keyof Awaited<ReturnType<typeof screens>>, 'alertLines' | 'safetyCards'>) =>
  async (name: string) =>
    (await screens(name))[key];

async function riskAlert(name: string) {
  const createAlert = jest.fn(async (_alert: { message: string }) => undefined);
  const ptm = make(PtmRecomputeService, db(users(person(name))), null, null, { createAlert });
  await ptm['maybeFireRedTransitionAlert']('cl1', null, stub({ id: 'p1', risk_score: 0.9 }));
  return createAlert.mock.calls[0][0].message;
}

/** The coach's list of chats; `clientIds` are the clients this coach may open. */
async function inbox(name: string, clientIds = ['cl1']) {
  const people = [person(name), person('Ann Lee', { id: 'cl2', email: 'ann.lee@example.com' })];
  const last = people.map((p) => ({
    ...{ id: `m-${p.id}`, client_id: p.id, sender_id: p.id, body: 'Hi', voice_url: null },
    ...{ deleted_at: null, edited_at: null, created_at: AT, card_type: null },
  }));
  const asked = (ids: unknown, id: string) => Array.isArray(ids) && ids.includes(id);
  const service = make(
    MessagingInboxService,
    db(
      {
        user: {
          findMany: async (q) =>
            people.filter((p) => asked(stub<{ where: { id: { in: [] } } }>(q).where.id.in, p.id)),
        },
      },
      (sql) =>
        last.filter((r) =>
          stub<{ values: unknown[] }>(sql).values.some((v) => asked(v, r.client_id)),
        ),
    ),
    {
      blockSets: async () => ({ hidden: new Set() }),
      unreadCountForCoach: async () => ({ by_client: {}, total: 0 }),
    },
    {
      getHeadCoachIdForSubCoach: async () => 'co1',
      getAuthorizedClientIds: async () => clientIds,
    },
  );
  return (await service.inboxForCoach('co1', {})).items.map((i) => i.counterpart.display_name);
}

/** One booking with co1, as `actor` reads it in the list of bookings. */
async function booking(name: string, actor: object = { id: 'co1', role: 'coach' }) {
  const row = {
    ...{ id: 'b1', coach_id: 'co1', client_id: 'cl1', status: 'scheduled', video_url: null },
    ...{ start_at: AT, end_at: AT, coach: person('Pat Lee'), client: person(name) },
  };
  const service = make(
    SchedulingService,
    db({ coachingSession: { findMany: async () => [row] } }),
    {},
  );
  return (await service.listSessionsForActor(stub(actor), {}))[0].client_name;
}

const noConfig = { get: () => undefined };
async function digest(name: string, type: 'daily' | 'weekly', template: string) {
  const service = make(DigestService, db(users(person(name))), null, noConfig);
  const data = await service['_buildCoachDigestData']('co1', type);
  const html = service['_render'](template, { ...data, links: {} });
  return /<div class="client-name">([^<]*)/.exec(html)?.[1];
}

/** Every notice of the last payment step: a missed payment, or a dispute. */
async function paymentNotices(name: string, dispute: boolean) {
  const purchase = {
    ...{ coach_user_id: 'co1', client_user_id: 'cl1', moved_away_at: null },
    ...{ amount_cents: 4900, currency: 'usd' },
  };
  const state = { id: 'd1', status: 'active', entered_at: AT, purchase };
  const coach = person('Pat Lee', { id: 'co1', email: 'pat@example.org' });
  const byId = async (q: unknown) =>
    stub<{ where: { id: string } }>(q).where.id === 'co1' ? coach : person(name);
  const dunning = make(
    DunningV2Service,
    db({ dunningState: { findUnique: async () => state }, user: { findUnique: byId } }),
  );
  const claim = { dunningStateId: 'd1', stepIndex: 3, isLateReversalCycle: dispute };
  const ctx = await dunning['buildDispatchContext'](stub(claim));
  const push = jest.fn(async (_to: string, _title: string, _body: string) => undefined);
  const row = jest.fn(async (_row: object) => undefined);
  const send = jest.fn(
    async (_mail: { template: EmailTemplateKey; data: Record<string, unknown> }) => undefined,
  );
  const emit = jest.fn(async (_a: { message: string }, _only: object, _push: object) => undefined);
  const dispatcher = make(
    DunningV2Dispatcher,
    new DunningEscalationClassifier(),
    new DunningV2Renderer(),
    make(DunningV2Telemetry),
    { pushToUser: push, createNotification: row },
    { send },
    { emit },
  );
  // The plain sentences, never the now and then dry one.
  const plain = jest.spyOn(Math, 'random').mockReturnValue(0.99);
  if (ctx) await dispatcher.dispatchStep(ctx);
  plain.mockRestore();
  const [client, own] = send.mock.calls.map(([m]) => m);
  const rendered = make(EmailService, db({}), noConfig).render(own.template, own.data);
  return {
    coachRow: emit.mock.calls[0][0].message,
    coachPush: emit.mock.calls[0][2],
    coachMail: String(own.data.roman_body),
    coachSubject: rendered.subject,
    clientReads: [push.mock.calls, row.mock.calls, client.data],
  };
}
/** Every place the text names the client. */
const wordsOf = async (name: string, dispute: boolean, key: 'coachRow' | 'coachMail') => {
  const text = (await paymentNotices(name, dispute))[key];
  const at =
    key === 'coachRow'
      ? [/^(.*?)'s (?:payment failed|bank opened)/]
      : [
          /ne of your clients, (.*?), (?:has a payment|opened a dispute)/,
          /Clients, then (.*?)\.\n/,
        ];
  return at.map((re) => re.exec(text)?.[1]);
};

/** One paid sale with an open dispute and a failing renewal, read by co1. */
function money(name: string, coach_id = 'co1') {
  const store = new StatefulPrisma();
  const sale = { client_user_id: 'cl1', coach_user_id: 'co1', package_id: 'pk1', source: null };
  const usd = { currency: 'usd', created_at: AT };
  store.state = {
    user: [person(name, { coach_id })],
    coachPackage: [{ id: 'pk1', name: 'Plan', interval: null }],
    clientPurchase: [
      {
        ...{ ...sale, ...usd, id: 'p1', amount_cents: 4900, billing_type: 'one_time' },
        ...{ status: 'past_due', updated_at: AT, last_error: null },
      },
    ],
    dunningState: [],
    chargeDispute: [
      {
        ...{ ...usd, id: 'dp1', purchase_id: 'p1', status: 'needs_response', reason: 'other' },
        ...{ amount_cents: 4900, evidence_due_by: null },
      },
    ],
    chargeRefund: [
      {
        ...{ ...usd, id: 'r1', purchase_id: 'p1', amount_cents: 100, status: 'succeeded' },
        ...{ posted_at: AT, stripe_charge_id: 'ch1' },
      },
    ],
    splitLedgerEntry: [
      {
        ...{ ...usd, id: 'l1', purchase_id: 'p1', kind: 'destination', payee_user_id: 'co1' },
        ...{ amount_cents: 4800, reversed_cents: 0, status: 'posted', posted_at: AT },
      },
    ],
  };
  const read = (model: string) => ({
    findMany: async (args: Record<string, unknown> = {}) => findMany(store, model, args),
    findFirst: async (args: Record<string, unknown> = {}) => findMany(store, model, args)[0],
  });
  const models = ['user', 'clientPurchase', 'chargeDispute', 'chargeRefund', 'splitLedgerEntry'];
  const nothing = { findMany: async () => [], findUnique: async () => null };
  const service = make(CoachMoneyService, {
    ...Object.fromEntries(models.map((m) => [m, read(m)])),
    ...{ connectAccount: nothing, subCoachAssignment: nothing, notification: nothing },
  });
  const day = 86_400_000;
  const window = { from: new Date(AT.getTime() - day), to: new Date(AT.getTime() + day) };
  return {
    charges: async () => (await service.listCharges('co1', { status: 'all' })).charges,
    charge: async () => (await service.getChargeBreakdown('co1', 'p1')).charge,
    attention: async () => (await service.getAttention('co1')).items,
    csv: async () => {
      const [, ...rows] = (await service.exportCsv('co1', window)).trim().split('\r\n');
      const cell = (row: string, column: (typeof MONEY_CSV_COLUMNS)[number]) =>
        row.split(',')[MONEY_CSV_COLUMNS.indexOf(column)];
      return Object.fromEntries(rows.map((r) => [cell(r, 'type'), cell(r, 'client')]));
    },
  };
}
/** A sale the coach still owes money on, sold by `seller`. */
async function recovery(name: string, seller: string) {
  const purchase = { client: person(name), package: null };
  const settlement = {
    ...{ purchase_id: 'p1', stripe_charge_id: 'ch1', coach_user_id: seller, purchase },
  };
  const row = { id: 'rc1', amount_cents: 1, currency: 'usd', created_at: AT, settlement };
  const service = make(CoachMoneyService, db({ payeeRecovery: { findMany: async () => [row] } }));
  // The delegate is read off the client, as in production.
  Object.assign(service, { prisma: { payeeRecovery: { findMany: async () => [row] } } });
  return (await service['loadRecoveries']('co1', {}))?.[0].client_name;
}

/** What the coach's month and the dates of a repeat booking read of a session the client has. */
async function calendarNames(name: string) {
  const session = {
    ...{ id: 's1', client_id: 'cl1', start_at: AT, end_at: AT, status: 'scheduled', title: 'Call' },
    ...{ video_url: null, series_id: null, session_type: { name: 'Call' }, client: person(name) },
  };
  const prisma = db({ coachingSession: { findMany: async () => [session] } });
  const access = { sessionsStillTheirs: async () => ({}) };
  const open = { coachTimezone: async () => 'America/Los_Angeles' };
  const range = { from: '2026-12-01T08:00:00.000Z', to: '2027-01-01T08:00:00.000Z' };
  const coach = stub<Parameters<SchedulingCoachCalendarService['getMyMonth']>[0]>({
    ...{ id: 'co1', role: 'coach' },
  });
  const calendar = make(SchedulingCoachCalendarService, prisma, access, open);
  const booking = make(SchedulingCoachBookingService, prisma, access);
  return {
    month: (await calendar.getMyMonth(coach, range)).sessions[0].client_name,
    takenBy: (await booking['namesOf']('co1', [AT])).get(AT.getTime()),
  };
}

type Words = (name: string) => string;
const same: Words = (name) => name;
/** The place, what it reads for a client saved as `name`, and the words around the name. */
const PLACES: Array<[string, (name: string) => Promise<unknown>, (n: string) => unknown]> = [
  ['the client list, GET /coach/clients', screen('clientList'), same],
  ['a client archived, back or opened', screen('archived'), same],
  ["a client's summary", screen('summary'), same],
  ['the weight alert', screen('weightAlert'), same],
  ['the missed workouts alert', screen('workoutAlert'), same],
  ['the needs attention list', screen('attention'), same],
  ['the at-risk list', screen('atRisk'), same],
  ['the win streaks', screen('streak'), same],
  ["the home's inbox tab", screen('inboxTab'), same],
  ['a safety alert row', screen('queueRow'), same],
  ["the home's wins", screen('homeWin'), same],
  ['the risk alert', riskAlert, (n) => `${n} crossed into the red risk band (90%).`],
  ['the inbox, GET /coach/inbox', (name) => inbox(name), (n) => [n]],
  ['a booking and a booking request', (name) => booking(name), same],
  ['the month of the calendar', async (name) => (await calendarNames(name)).month, same],
  [
    'who has the time of a repeat booking',
    async (name) => (await calendarNames(name)).takenBy,
    same,
  ],
  ['the missed payment notice', (n) => wordsOf(n, false, 'coachRow'), (n) => [n]],
  ['the missed payment mail', (n) => wordsOf(n, false, 'coachMail'), (n) => [n, n]],
  ['the dispute notice', (n) => wordsOf(n, true, 'coachRow'), (n) => [n]],
  ['the dispute mail', (n) => wordsOf(n, true, 'coachMail'), (n) => [n, n]],
  [
    'the list of charges',
    async (n) => pick(pick(await money(n).charges(), 'client'), 'name'),
    (n) => [n],
  ],
  ['one charge', async (n) => (await money(n).charge()).client.name, same],
  [
    'the money to-do list, a failed payment and a dispute',
    async (n) => (await money(n).attention()).map((i) => [i.kind, 'client' in i && i.client?.name]),
    (n) => [
      ['failed_payment', n],
      ['dispute', n],
    ],
  ],
  ['the tax file, a sale and a refund', (n) => money(n).csv(), (n) => ({ sale: n, refund: n })],
  ["a sale the coach's next payouts still pay back", (n) => recovery(n, 'co1'), same],
];

describe.each(PLACES)('NAME-SOURCE-BE, the coach reads %s', (_place, read, words) => {
  it.each(NO_NAME)('a client saved as %p reads with the email', async (name) => {
    expect(await read(name)).toEqual(words(SHOWN));
  });

  it('a real name reads as it is (control)', async () => {
    expect(await read('Sam Lee')).toEqual(words('Sam Lee'));
  });
});

// The first name only (approved words); a client with no name has none, so the whole of it stands.
describe('NAME-SOURCE-BE, the lines of the safety cards and the alerts', () => {
  const lines = (whole: string, first: string) => [
    `Urgent: Roman sent ${whole} a medical safety reply. Check in with them \u2192`,
    `Roman sent ${whole} an eating-disorder safety reply. Check in with them \u2192`,
    `Roman sent ${first} a crisis safety reply. Please check in with them today.`,
    `Something ${first} wrote in the community set off the safety check. Please check in with them today.`,
  ];
  it.each([
    ['', SHOWN, SHOWN],
    [EMAIL, SHOWN, SHOWN],
    ['Sam Lee', 'Sam Lee', 'Sam'],
  ])('a client saved as %p', async (name, whole, first) => {
    const read = await screens(name);
    expect(read.safetyCards).toEqual(lines(whole, first));
    expect(read.safetyCard).toBe(lines(whole, first)[2]);
  });

  // COACH-COUNT-BE: an archived client is in no count, and the coach still reads the safety alert.
  it.each([
    ['', SHOWN, SHOWN],
    ['Sam Lee', 'Sam Lee', 'Sam'],
  ])('a safety alert about an archived client saved as %p', async (name, whole, first) => {
    const client = person(name, { archived_at: AT });
    const alert = {
      ...{ id: 'a1', client_id: 'cl1', alert_type: 'community_text_safety', created_at: AT },
      ...{ message: 'stored', acknowledged_at: null, client },
    };
    const prisma = db({
      user: {
        findMany: async (q) => ('archived_at' in stub<{ where: object }>(q).where ? [] : [client]),
      },
      coachAlert: { findMany: async () => [alert], findFirst: async () => alert },
    });
    const center = make(CommandCenterService, prisma, {});
    for (const row of [
      (await center.getActionQueue('co1', {})).items[0],
      await center.getSafetyAlert('a1', 'co1'),
    ]) {
      expect([row.client_name, row.message]).toEqual([whole, lines(whole, first)[3]]);
    }
  });

  // The row above the line already reads "Client (the email)".
  it.each([
    ['', 'Your client'],
    ['Sam Lee', 'Sam Lee'],
  ])('the line of a weight or workout alert, saved as %p', async (name, who) => {
    expect((await screens(name)).alertLines).toEqual([
      `${who} weight has increased 3+ consecutive days`,
      `${who} has not logged a workout in 5+ days`,
    ]);
  });
});

describe.each([
  ['daily', 'digest-coach'],
  ['weekly', 'digest-coach-weekly'],
] as const)('NAME-SOURCE-BE, the coach reads the %s mail', (type, template) => {
  it.each([...NO_NAME.map((n) => [n, SHOWN]), ['Sam Lee', 'Sam']])(
    'a client saved as %p reads %p',
    async (name, shown) => {
      expect(await digest(name, type, template)).toBe(shown);
    },
  );
});

// The seat's case (AUDIT LO 7947409726, B1).
describe("NAME-SOURCE-BE, the coach's client list with three clients who have no name", () => {
  const list = async (...people: string[][]) => {
    const rows = people.map(([id, name]) => person(name, { id, email: `${id}@example.com` }));
    const service = make(CoachService, db({ user: { findMany: async () => rows } }));
    return pick(await service.getClients('co1'), 'name');
  };

  it('tells the three apart', async () => {
    expect(new Set(await list(['ann', ''], ['bea', ''], ['cat', ''])).size).toBe(3);
  });

  it('a real name reads as it is (control)', async () => {
    expect(await list(['ann', 'Sam Lee'], ['bea', 'Kim Park'])).toEqual(['Sam Lee', 'Kim Park']);
  });
});

describe('NAME-SOURCE-BE, the two helpers', () => {
  it.each([...NO_NAME, null, undefined])('clientForCoach: %p is no name', (name) => {
    expect(clientForCoach(name, ` ${EMAIL} `)).toBe(SHOWN);
    expect(clientForCoach(name, null)).toBe('Client');
  });

  it('clientForCoach: a real name is trimmed and kept', () => {
    expect(clientForCoach(' Sam Lee ', EMAIL)).toBe('Sam Lee');
    expect(clientForCoach('jo.smith', EMAIL)).toBe('jo.smith');
  });

  it.each([...NO_NAME, null, undefined])('personName: %p is no name', (name) => {
    expect(personName(name, 'none')).toBe('none');
  });

  it('personName: a real name is trimmed and kept', () => {
    expect(personName(' Sam Lee ', 'none')).toBe('Sam Lee');
  });
});

// ── Who never reads the email ─────────────────────────────────────────────
// Another client, a space member and a guest are in name-source-readers-be.spec.ts too (the
// leaderboard, the people to tag, the views of a space, the pages of a space link and an invite).
describe("NAME-SOURCE-BE, who never reads the client's email", () => {
  const silent = (words: unknown) =>
    expect(JSON.stringify(words).toLowerCase()).not.toContain('jo.smith');

  it.each([false, true])('a lock screen: the payment step (dispute %p)', async (dispute) => {
    for (const name of NO_NAME) {
      const { coachPush, coachSubject } = await paymentNotices(name, dispute);
      expect(JSON.stringify(coachPush)).toContain('Your client');
      // A mail app shows the subject on the lock screen.
      expect(coachSubject).toBe('A payment from Your client needs attention');
      silent([coachPush, coachSubject]);
    }
  });

  it('a lock screen: an alert about a client has fixed words', () => {
    silent(lockScreenCopy(NotificationKind.COACH_ALERT, SHOWN, {}, AT));
  });

  it.each([false, true])(
    "the client's own notices stay as they were (dispute %p)",
    async (dispute) => {
      const none = (await paymentNotices('', dispute)).clientReads;
      silent(none);
      expect(JSON.stringify(none)).not.toContain('Client (');
      expect(JSON.stringify(none)).toContain('"clientName":"Your client"');
      const named = (await paymentNotices('Sam Lee', dispute)).clientReads;
      expect(JSON.stringify(named)).toContain('"clientName":"Sam Lee"');
    },
  );

  it.each([
    ['', 'Client'],
    [EMAIL, 'Client'],
    ['Sam Lee', 'Sam Lee'],
  ])('another coach: the money records of a client who moved away, saved as %p', async (n, who) => {
    const moved = money(n, 'co2');
    const read = [await moved.charges(), await moved.charge(), await moved.csv()];
    expect(read).toEqual([
      [expect.objectContaining({ client: { id: '', name: who } })],
      expect.objectContaining({ client: { id: '', name: who } }),
      { sale: who, refund: who },
    ]);
    silent(read);
    expect(await moved.attention()).toEqual([]);
  });

  it("another coach: a head coach reads no name on an assistant coach's sale", async () => {
    expect(await recovery('', 'sub1')).toBeNull();
  });

  it.each([
    ['the client in it', { id: 'cl1', role: 'student' }],
    ['someone who is not its coach', { id: 'own1', role: 'owner' }],
  ])('a booking, read by %s', async (_who, actor) => {
    for (const name of NO_NAME) expect(await booking(name, actor)).toBeNull();
    expect(await booking('Sam Lee', actor)).toBe('Sam Lee');
  });

  it('an assistant coach without that client: the inbox', async () => {
    expect(await inbox('', ['cl2'])).toEqual(['Ann Lee']);
  });

  // A public space's alert is one copy per leader; a leader who is the client's own coach gets
  // just that copy, so that coach still reads which client it is.
  const spaceLines: Array<[string, (first: string) => string]> = [
    [
      'community_photo_safety',
      (first) =>
        `Our safety check stopped a space chat photo from ${first}. Please check in with them today.`,
    ],
    [
      'community_text_safety',
      (first) =>
        `Something ${first} wrote in the community set off the safety check. Please check in with them today.`,
    ],
  ];
  it.each([
    ['', [], 'Client', 'Client'],
    [EMAIL, [], 'Client', 'Client'],
    ['Sam Lee', [], 'Sam Lee', 'Sam'],
    ['', ['cl1'], SHOWN, SHOWN],
    ['Sam Lee', ['cl1'], 'Sam Lee', 'Sam'],
  ])(
    'a space leader: the photo and the text alert saved as %p, own clients %j',
    async (name, own, who, first) => {
      for (const [alert_type, line] of spaceLines) {
        const alert = {
          ...{ id: 'a1', client_id: 'cl1', alert_type, created_at: AT, acknowledged_at: null },
          ...{ message: 'stored', payload: { space_id: 's1' }, client: person(name) },
        };
        const prisma = db({
          communityCohort: { findMany: async () => [{ id: 's1' }] },
          coachAlert: { findMany: async () => [alert], findFirst: async () => alert },
        });
        const scope = {
          getAuthorizedClientIds: async () => own,
          getHeadCoachIdForSubCoach: async () => null,
        };
        const center = make(CommandCenterService, prisma, {}, null, scope);
        for (const row of [
          (await center.getActionQueue('lead1', {})).items[0],
          await center.getSafetyAlert('a1', 'lead1'),
        ]) {
          expect([row.client_name, row.message]).toEqual([who, line(first)]);
          if (own.length === 0) silent(row);
        }
      }
    },
  );
});
