/**
 * CRISIS-STAFF-OFF-BE (owner #203-E34), as COMMUNITY-ALERT-BE leaves it (owner #DYN-E66: the people who run the
 * community and the poster's own coach are told, nobody at TGP; the staff alert's code is gone). O1: a community text
 * Roman's crisis check matches tells no owner-role account, from any community write, the word-list refusal R1 or the
 * photo or caption refusal R2; a direct message is not checked at all. Guards: the poster's answer, its 422s and the
 * photo safety alert (O3); every safety push, a plain coach_alert push and the money check are still sent (O4).
 * The writes run the crisis table's world (crisis-text-world.ts); samples are its ROT13 constants, described by kind
 * only ([R22]).
 */
import { ReconciliationDailyCron } from '../../../src/checkout/reconciliation-daily.cron';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import {
  SAFETY_ALERT_PUSH_BODY,
  SPACE_SAFETY_ALERT_PUSH_BODY,
} from '../../../src/notifications/push/lock-screen-copy';
import {
  COACH,
  DAY,
  IMAGES,
  MEMBER,
  ORDINARY,
  PATHS,
  POSTER,
  REFUSED_MATCH,
  REFUSED_ORDINARY,
  SELF_HARM,
  SPACE,
  STAFF_A,
  STAFF_B,
  TEAM,
  WS,
  type Row,
  type World,
  asSent,
  captionEditRefused,
  eachPath,
  photoRefused,
  poster,
  pushesOf,
  settled,
  stub,
  world,
} from './crisis-text-world';

// COMMUNITY-MENTIONS-BE-2 (fix 3): this suite's fakes are built for the mentions switch off, so it pins
// FEATURE_COMMUNITY_MENTIONS off (the All switches on check turns every switch on): saved, removed, put back.
const mentionsWas = process.env.FEATURE_COMMUNITY_MENTIONS;
beforeEach(() => void delete process.env.FEATURE_COMMUNITY_MENTIONS);
afterAll(() => {
  if (mentionsWas === undefined) delete process.env.FEATURE_COMMUNITY_MENTIONS;
  else process.env.FEATURE_COMMUNITY_MENTIONS = mentionsWas;
});

const CHECK = 'COMMUNITY_CRISIS_CHECK_ENABLED';
const SPACE_LEAD = '4f4a2c1e-8b1f-4c55-9a0e-1f2e3d4c5b6d';

beforeEach(() => {
  delete process.env[CHECK];
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env[CHECK];
  for (const k of Object.keys(IMAGES)) delete process.env[k];
});

/** The poster's answer, or the body of the 422 the phone receives. */
const bodyOf = (got: unknown): Row => (got instanceof Error ? asSent(got).body : (got as Row));

// ─── The universe: every community write that is checked, and its two refusals ────────────────────────────────────────

interface Caller {
  id: string;
  /** The write, with a text Roman's crisis check matches. */
  write: (w: World) => Promise<unknown>;
}
const CALLERS: Caller[] = [
  ...PATHS.map((p) => ({ id: p.id, write: (w: World) => p.write(w, SELF_HARM) })),
  ...PATHS.map((p) => ({
    id: `R1 word-list refusal, from ${p.id}`,
    write: (w: World) => p.write(w, REFUSED_MATCH).catch((e: unknown) => e),
  })),
  {
    id: 'R2 photo refusal, S1 PHOTO_NOT_ALLOWED',
    write: photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', SELF_HARM),
  },
  {
    id: 'R2 caption refusal, S1 CAPTION_NOT_ALLOWED',
    write: photoRefused('CAPTION_NOT_ALLOWED', 'invalid_caption', SELF_HARM),
  },
  { id: 'R2 caption refusal, S2 caption edit', write: captionEditRefused(SELF_HARM) },
];
const EACH = CALLERS.map((c) => [c.id, c] as const);

// ─── O1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('O1 (#203-E34): a community crisis match tells no owner-role account', () => {
  it.each(EACH)(
    '%s: the write matched, and no inbox row, no push and no PushOutbox row for either owner-role account',
    async (_n, c) => {
      const w = world();
      const rows = jest.spyOn(w.notifications, 'createNotification');
      const sends = jest.spyOn(w.notifications, 'sendPush');
      const got = await c.write(w);
      await settled();
      expect(bodyOf(got).crisis_flag).toBe(true);
      const staff = (x: { user_id?: unknown }) => x.user_id === STAFF_A || x.user_id === STAFF_B;
      expect(rows.mock.calls.map(([x]) => x).filter(staff)).toEqual([]);
      expect(sends.mock.calls.map(([x]) => x).filter(staff)).toEqual([]);
      expect(w.inbox.filter(staff)).toEqual([]);
      expect(pushesOf(w).filter(staff)).toEqual([]);
    },
  );

  it('a direct message that matches: no crisis_flag, and nobody is told', async () => {
    const w = world();
    const sent = await w.dms.send(poster, WS, MEMBER, SELF_HARM);
    await settled();
    expect(sent).not.toHaveProperty('crisis_flag');
    expect([w.mem.table('coachAlert'), w.inbox, pushesOf(w)]).toEqual([[], [], []]);
  });
});

// ─── O3 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** An answer's JSON with ids and instants masked, so two writes in two worlds compare byte for byte. */
const masked = (a: unknown) =>
  JSON.stringify(a)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<at>');

describe('O3 (guard, green at main too): what the poster gets is as at main', () => {
  it.each(eachPath)('%s: a match answers crisis_flag: true', async (_n, p) => {
    const a = await p.write(world(), SELF_HARM);
    expect(a.crisis_flag).toBe(true);
  });

  it.each(eachPath)(
    '%s: an ordinary text gets no field, and a match is that same answer byte for byte plus the one key',
    async (_n, p) => {
      const ordinary = await p.write(world(), ORDINARY);
      const { crisis_flag, ...rest } = await p.write(world(), SELF_HARM);
      expect(ordinary).not.toHaveProperty('crisis_flag');
      expect(crisis_flag).toBe(true);
      expect(masked(rest).split(SELF_HARM).join(ORDINARY)).toBe(masked(ordinary));
    },
  );

  it.each(eachPath)(
    'R1 from %s: the 422 keeps crisis_flag: true beside the same keys',
    async (_n, p) => {
      const match = asSent(await p.write(world(), REFUSED_MATCH).catch((e: unknown) => e));
      const plain = asSent(await p.write(world(), REFUSED_ORDINARY).catch((e: unknown) => e));
      expect([match.status, plain.status]).toEqual([422, 422]);
      expect(match.body).toMatchObject({
        code: 'community.content.rejected',
        error: 'content_rejected',
        crisis_flag: true,
      });
      expect(Object.keys(match.body).sort()).toEqual(
        [...Object.keys(plain.body), 'crisis_flag'].sort(),
      );
    },
  );

  it.each([
    ['S1 PHOTO_NOT_ALLOWED', (t: string) => photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', t)],
    [
      'S1 CAPTION_NOT_ALLOWED',
      (t: string) => photoRefused('CAPTION_NOT_ALLOWED', 'invalid_caption', t),
    ],
    ['S2 caption edit CAPTION_NOT_ALLOWED', (t: string) => captionEditRefused(t)],
  ] as const)(
    'R2 %s: the 422 keeps its own code with crisis_flag: true beside the same keys',
    async (name, refusal) => {
      const match = asSent(await refusal(SELF_HARM)(world()));
      const plain = asSent(await refusal(ORDINARY)(world()));
      expect([match.status, plain.status]).toEqual([422, 422]);
      expect(match.body).toMatchObject({ code: name.split(' ').pop(), crisis_flag: true });
      expect(Object.keys(match.body).sort()).toEqual(
        [...Object.keys(plain.body), 'crisis_flag'].sort(),
      );
    },
  );

  it.each(eachPath)(
    '%s: COMMUNITY_CRISIS_CHECK_ENABLED "false": a match and a refused match read as main',
    async (_n, p) => {
      process.env[CHECK] = 'false';
      const w = world();
      const a = await p.write(w, SELF_HARM);
      const refused = asSent(await p.write(w, REFUSED_MATCH).catch((e: unknown) => e));
      await settled();
      expect(a).not.toHaveProperty('crisis_flag');
      expect(refused.status).toBe(422);
      expect(refused.body).not.toHaveProperty('crisis_flag');
      expect(w.inbox).toEqual([]);
      expect(pushesOf(w)).toEqual([]);
    },
  );

  it("R2 S1 photo refusal: the photo safety alert still goes to the poster's coach and to the space's side", async () => {
    const w = world({ others: [SPACE_LEAD] });
    w.person(SPACE_LEAD, 'coach');
    w.mem.table('communityWorkspace')[0].coach_id = SPACE_LEAD;
    const got = await photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', SELF_HARM)(w);
    await settled();
    expect(asSent(got).body).toMatchObject({ code: 'PHOTO_NOT_ALLOWED', crisis_flag: true });
    const alert = {
      client_id: POSTER,
      alert_type: 'community_photo_safety',
      severity: 'critical',
      message: SPACE_SAFETY_ALERT_PUSH_BODY,
      payload: { space_id: SPACE },
    };
    const own = { message: SAFETY_ALERT_PUSH_BODY.community_photo_safety, payload: null };
    expect(w.mem.table('coachAlert')).toEqual([
      expect.objectContaining({ ...alert, coach_id: COACH, ...own }),
      expect.objectContaining({ ...alert, coach_id: SPACE_LEAD }),
      expect.objectContaining({ ...alert, coach_id: TEAM }),
    ]);
  });
});

// ─── O4 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The recorded Expo client's send. */
const expoOf = (w: World) => (w.delivery as unknown as { client: { send: jest.Mock } }).client.send;

describe('O4 (guard): every queued push is sent by the worker', () => {
  const KEYS = Object.keys(SAFETY_ALERT_PUSH_BODY);
  it("the safety keys are Roman's three and the community's two", () => {
    expect([...KEYS].sort()).toEqual(
      [
        'community_photo_safety',
        'community_text_safety',
        'roman_crisis_reply',
        'roman_eating_disorder_reply',
        'roman_urgent_reply',
      ].sort(),
    );
  });

  const ROWS: Array<[string, Record<string, unknown> | null]> = [
    ...KEYS.map(
      (k) =>
        [`safety key ${k}`, { safetyAlert: k, alertId: `alert-${k}` }] as [
          string,
          Record<string, unknown>,
        ],
    ),
    [
      "the photo safety alert's space copy",
      { safetyAlert: 'community_photo_safety', alertId: 'alert-space', spaceAlert: true },
    ],
    ['a coach_alert push with no safetyAlert', null],
  ];
  it.each(ROWS)('%s: queued, then sent', async (_n, context) => {
    const w = world();
    await w.notifications.sendPush({
      user_id: STAFF_A,
      kind: NotificationKind.COACH_ALERT,
      body: 'Body',
      deep_link: 'tgp://coach/alerts',
      context: context as never,
      dedupe_key: `coach_alert:${String(context?.alertId ?? 'plain')}`,
    });
    await w.delivery.drain();
    expect(w.out.rows.map((r) => [r.status, r.result_code])).toEqual([['sent', 'sent']]);
    expect(expoOf(w)).toHaveBeenCalledTimes(1);
  });

  it('the money check: its row and push to the owner account are written, and the push is sent', async () => {
    const w = world();
    const cron = new ReconciliationDailyCron(
      stub({}),
      stub({}),
      w.notifications,
      stub({ user: { findFirst: jest.fn(async () => ({ id: STAFF_A })) } }),
    );
    const tally = { checked: 3, ok: 3, drift: 0, unknown: 0, failed: 0, stopped: null };
    const alerted = await (
      cron as unknown as { alertOwner(t: typeof tally, now: Date): Promise<boolean> }
    ).alertOwner(tally, DAY);
    expect(alerted).toBe(true);
    expect(w.inbox.map((r) => [r.user_id, r.kind, (r.payload as Row).type])).toEqual([
      [STAFF_A, NotificationKind.COACH_ALERT, 'money_check'],
    ]);
    expect(w.out.rows.map((r) => [r.user_id, r.dedupe_key])).toEqual([
      [STAFF_A, 'money_daily:2026-06-02'],
    ]);
    await w.delivery.drain();
    expect(w.out.rows.map((r) => [r.status, r.result_code])).toEqual([['sent', 'sent']]);
    expect(expoOf(w)).toHaveBeenCalledTimes(1);
  });
});

// The safety service the table builds is the one under test (a guard against a world that bypasses it).
it('the world drives the real CommunitySafetyService', () => {
  expect(world().safety).toBeInstanceOf(CommunitySafetyService);
});
