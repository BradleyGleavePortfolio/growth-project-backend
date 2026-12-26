/**
 * COMMUNITY-ALERT-BE (owner #DYN-E66, #DYN-E69): a client's text in a community that Roman's crisis check matches
 * alerts the people who run that community and the client's own coach, at once, each at most once in 24 hours about the
 * same writer; nobody at TGP. The numbers are the points of the order. Who may read an alert afterwards (point 6) is in
 * test/space-photo-safety-alerts.spec.ts and, over the real database, test/rls/community-text-alert-rls.spec.ts.
 * The writes run the crisis table's world (crisis-text-world.ts: the real services, the real check, the real alert,
 * inbox and push stack). Samples are its ROT13 constants, described by kind only ([R22]).
 */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import type { User } from '@prisma/client';
import { classifySafety } from '../../../src/roman/guardrails/safety-router';
import {
  CHALLENGE,
  COACH,
  EMERGENCY,
  IMAGES,
  MEMBER,
  NIGHT,
  ORDINARY,
  PATHS,
  POSTER,
  POSTER_NAME,
  REFUSED_MATCH,
  REFUSED_ORDINARY,
  SELF_HARM,
  SPACE,
  STAFF_A,
  STAFF_B,
  TEAM,
  WS,
  type Answer,
  type World,
  answer,
  asSent,
  captionEditRefused,
  photoRefused,
  poster,
  pushesOf,
  settled,
  stub,
  world,
} from './crisis-text-world';

const SWITCHES = [
  'COMMUNITY_CRISIS_CHECK_ENABLED',
  'FEATURE_COMMUNITY_MENTIONS', // this world's fakes are built for the mentions switch off
  'FEATURE_COMMUNITY_SPACE_PUSH',
  ...Object.keys(IMAGES),
];
const kept = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]]));
beforeEach(() => SWITCHES.forEach((k) => delete process.env[k]));
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  for (const [k, v] of Object.entries(kept)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const TEXT = 'community_text_safety';
const PHOTO = 'community_photo_safety';
// The photo's four lines, word for word (point 8).
const CLIENT_PUSH = 'Urgent safety alert for one of your clients. Open TGP to see details.';
const CLIENT_INBOX = 'Urgent safety alert for one of your clients. Tap to see details.';
const SPACE_PUSH = 'Urgent safety alert in one of your spaces. Open TGP to see details.';
const SPACE_INBOX = 'Urgent safety alert in one of your spaces. Tap to see details.';

const LEAD = 'lead-1'; // owns the community; coaches nobody here
const HALL_TEAM = 'team-2'; // an assistant of another space of the community, one that is not public
const OPEN_TEAM = 'team-3'; // an assistant of a public space of the community
const GONE = 'team-4'; // was an assistant of SPACE
const HELPER = 'team-5'; // an assistant's row in SPACE on a client's account

const user = (w: World, id: string) => w.mem.table('user').find((u) => u.id === id)!;
const community = (w: World) => w.mem.table('communityWorkspace').find((c) => c.id === WS)!;
const space = (w: World) => w.mem.table('communityCohort').find((c) => c.id === SPACE)!;

/** LEAD owns the community; the writer's own coach (COACH) leads nothing in it. */
function cast() {
  const w = world({ others: [LEAD, HALL_TEAM, OPEN_TEAM, GONE, HELPER] });
  community(w).coach_id = LEAD;
  for (const id of [LEAD, HALL_TEAM, OPEN_TEAM, GONE]) w.person(id, 'coach');
  w.person(HELPER, 'student', LEAD);
  w.mem.seed('communityCohort', {
    id: 'space-members',
    workspace_id: WS,
    visibility: 'members',
    archived_at: null,
  });
  w.mem.seed('communityCohort', {
    id: 'space-open',
    workspace_id: WS,
    visibility: 'public',
    archived_at: null,
  });
  w.row(HALL_TEAM, 'space-members', 'coach');
  w.row(OPEN_TEAM, 'space-open', 'assistant');
  w.row(GONE, SPACE, 'assistant', 'removed');
  w.row(HELPER, SPACE, 'assistant');
  return w;
}

const alertsOf = (w: World, kind = TEXT) =>
  w.mem.table('coachAlert').filter((a) => a.alert_type === kind);
/** Who was told, sorted: one entry for each alert of the kind. */
const told = (w: World, kind = TEXT) =>
  alertsOf(w, kind)
    .map((a) => String(a.coach_id))
    .sort();
/** Every alert is some time older now. */
const later = (w: World, hours: number) => {
  for (const a of w.mem.table('coachAlert'))
    a.created_at = new Date((a.created_at as Date).getTime() - hours * 3_600_000);
};
const spaceCopy = (coach_id: string) => ({
  coach_id,
  message: SPACE_PUSH,
  payload: { space_id: SPACE },
});
const hallCopy = (coach_id: string) => ({
  coach_id,
  message: SPACE_PUSH,
  payload: { community_id: WS },
});
const ownCopy = (coach_id: string) => ({ coach_id, message: CLIENT_PUSH, payload: null });
const written = (w: World, kind = TEXT) =>
  alertsOf(w, kind)
    .map(({ coach_id, message, payload }) => ({ coach_id, message, payload }))
    .sort((a, b) => String(a.coach_id).localeCompare(String(b.coach_id)));

const path = (id: string) => PATHS.find((p) => p.id.startsWith(id))!;
const post = async (w: World, text: string) =>
  answer(await w.posts.create(poster, WS, { title: ORDINARY, body: text }));
const chat = async (w: World, text: string, key?: string) =>
  answer(await w.chat.send(poster, SPACE, text, undefined, undefined, undefined, undefined, key));

interface Way {
  id: string;
  write: (w: World, text: string) => Promise<Answer>;
}
const IN_SPACE: Way[] = [
  path('S1'),
  path('S2'),
  {
    id: 'an edit of a post in the space',
    write: async (w, text) => {
      const id = w.seedPost(ORDINARY, ORDINARY);
      w.postRows.get(id)!.cohort_id = SPACE;
      return answer(await w.posts.edit(poster, id, { body: text }));
    },
  },
  {
    id: 'a comment on a post in the space',
    write: async (w, text) => {
      w.postRows.get(w.POST)!.cohort_id = SPACE;
      return answer(await w.posts.addComment(poster, w.POST, text));
    },
  },
  {
    id: 'a comment on a challenge in the space',
    write: async (w, text) => {
      Object.assign(w.challenges, {
        readableChallenge: async () => ({ id: CHALLENGE, workspace_id: WS, cohort_id: SPACE }),
      });
      return answer(await w.challenges.addComment(poster, CHALLENGE, text));
    },
  },
];
const IN_HALL: Way[] = ['S3', 'S4', 'S5', 'S7'].map(path);
const each = (ways: Way[]) => ways.map((x) => [x.id, x] as const);
const settledWrite = async (w: World, way: Way, text: string) => {
  const got = await way.write(w, text).catch((e: unknown) => e);
  await settled();
  return got;
};

describe('who is told', () => {
  it.each(each(IN_SPACE))(
    "1: %s: one critical alert each for the owner, the team of the space and the writer's own coach",
    async (_n, way) => {
      const w = cast();
      await settledWrite(w, way, SELF_HARM);
      expect(written(w)).toEqual([ownCopy(COACH), spaceCopy(LEAD), spaceCopy(TEAM)]);
      expect(alertsOf(w).every((a) => a.severity === 'critical' && a.client_id === POSTER)).toBe(
        true,
      );
    },
  );

  it.each(each(IN_HALL))(
    '1: %s, with no space: the owner, the team of every space that is not public, and the own coach',
    async (_n, way) => {
      const w = cast();
      await settledWrite(w, way, SELF_HARM);
      expect(written(w)).toEqual([
        ownCopy(COACH),
        hallCopy(LEAD),
        hallCopy(TEAM),
        hallCopy(HALL_TEAM),
      ]);
    },
  );

  it("1: a win is told in the community of the writer's own coach; one person gets one", async () => {
    const w = cast();
    user(w, POSTER).coach_id = LEAD;
    await settledWrite(w, path('S8'), SELF_HARM);
    expect(written(w)).toEqual([hallCopy(LEAD), hallCopy(TEAM), hallCopy(HALL_TEAM)]);
    const alone = cast(); // the own coach runs no community
    await settledWrite(alone, path('S8'), SELF_HARM);
    expect(written(alone)).toEqual([ownCopy(COACH)]);
  });

  it('1: the own coach who also leads there gets one, the one of the space', async () => {
    const w = cast();
    user(w, POSTER).coach_id = TEAM;
    await chat(w, SELF_HARM);
    await settled();
    expect(written(w)).toEqual([spaceCopy(LEAD), spaceCopy(TEAM)]);
  });

  it('1: an ordinary text and an ordinary refused text alert nobody', async () => {
    const w = cast();
    for (const way of [...IN_SPACE, ...IN_HALL, path('S8')]) {
      await settledWrite(w, way, ORDINARY);
      await settledWrite(w, way, REFUSED_ORDINARY);
    }
    expect(w.mem.table('coachAlert')).toEqual([]);
  });

  it("2: the team is told in a public space too; that space's team does not hear of the Hall", async () => {
    const w = cast();
    space(w).visibility = 'public';
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
    const hall = cast();
    space(hall).visibility = 'public';
    await post(hall, SELF_HARM);
    await settled();
    expect(told(hall)).toEqual([COACH, LEAD, HALL_TEAM]);
  });

  it("3: role owner is no way in, not with a coach's row in the space either", async () => {
    const w = cast();
    w.row(STAFF_A, 'space-members', 'coach');
    await chat(w, SELF_HARM);
    await post(w, SELF_HARM);
    await settled();
    expect(told(w)).toHaveLength(4); // COACH, LEAD, TEAM and HALL_TEAM
    for (const id of [STAFF_A, STAFF_B]) {
      expect(told(w)).not.toContain(id);
      expect(w.inbox.map((r) => r.user_id)).not.toContain(id);
      expect(pushesOf(w).map((r) => r.user_id)).not.toContain(id);
    }
  });

  it("3: an account of role owner that owns the community, or is the writer's own coach, is told as that", async () => {
    const w = cast();
    community(w).coach_id = STAFF_A;
    user(w, POSTER).coach_id = STAFF_B;
    await chat(w, SELF_HARM);
    await settled();
    expect(written(w)).toEqual([spaceCopy(STAFF_A), ownCopy(STAFF_B), spaceCopy(TEAM)]);
  });

  it('3: nobody to tell, no alert and no log line', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const w = cast();
    user(w, POSTER).coach_id = null;
    const got = await settledWrite(w, path('S8'), SELF_HARM);
    expect(got).toMatchObject({ crisis_flag: true });
    expect(w.mem.table('coachAlert')).toEqual([]);
    expect(
      warn.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith('community.')),
    ).toEqual([]);
  });

  it('4: never the writer, who may lead the community and be their own coach', async () => {
    const w = cast();
    community(w).coach_id = POSTER;
    user(w, POSTER).coach_id = POSTER;
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toEqual([TEAM]);
  });

  it('4: nobody who leads and is in a block with the writer, either way; the own coach who does not lead there is told', async () => {
    const w = cast();
    for (const [blocker_id, blocked_id] of [
      [POSTER, LEAD],
      [TEAM, POSTER],
      [POSTER, COACH],
    ]) {
      w.mem.seed('userBlock', { blocker_id, blocked_id });
    }
    await post(w, SELF_HARM);
    await settled();
    expect(written(w)).toEqual([ownCopy(COACH), hallCopy(HALL_TEAM)]);
  });

  it.each(['coach', 'owner'])(
    '4: the text of an account of role %s alerts nobody',
    async (role) => {
      const w = cast();
      user(w, POSTER).role = role;
      for (const way of [...IN_SPACE, ...IN_HALL, path('S8')])
        await settledWrite(w, way, SELF_HARM);
      expect(w.mem.table('coachAlert')).toEqual([]);
    },
  );

  it('5: a refused photo tells the same people, in a space that is not public too, and no role owner', async () => {
    const w = cast();
    await photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', ORDINARY)(w);
    await settled();
    expect(written(w, PHOTO)).toEqual([ownCopy(COACH), spaceCopy(LEAD), spaceCopy(TEAM)]);
  });
});

describe('once a day (A)', () => {
  it('A: a second match in another place tells only those who were not told in the last 24 hours', async () => {
    const w = cast();
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
    const again = await post(w, EMERGENCY);
    await settled();
    expect(told(w)).toEqual([COACH, LEAD, TEAM, HALL_TEAM]);
    expect(again.crisis_flag).toBe(true); // B: the writer gets the line each time
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toHaveLength(4);
    // The limit is for the row, the push and the inbox alike.
    expect(w.inbox.map((r) => r.user_id).sort()).toEqual(told(w));
    expect(
      pushesOf(w)
        .map((r) => r.user_id)
        .sort(),
    ).toEqual(told(w));
  });

  it('A: another writer is counted alone', async () => {
    const w = cast();
    await chat(w, SELF_HARM);
    await settled();
    const other = stub<User>({ id: MEMBER, role: 'student', coach_id: COACH });
    await w.chat.send(other, SPACE, SELF_HARM);
    await settled();
    expect(
      alertsOf(w)
        .filter((a) => a.client_id === MEMBER)
        .map((a) => a.coach_id)
        .sort(),
    ).toEqual([COACH, LEAD, TEAM]);
  });

  it('A: it holds after the alert was dismissed, for an edit and for a refused text sent again', async () => {
    const w = cast();
    await chat(w, SELF_HARM);
    await settled();
    for (const a of w.mem.table('coachAlert')) a.acknowledged_at = new Date();
    await chat(w, SELF_HARM);
    await settledWrite(w, path('S2'), SELF_HARM);
    for (let i = 0; i < 2; i += 1) {
      const refused = asSent(await settledWrite(w, path('S1'), REFUSED_MATCH));
      expect(refused).toMatchObject({ status: 422, body: { crisis_flag: true } }); // B
    }
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
  });

  it('A: 24 hours count from the last one that person got', async () => {
    const w = cast();
    await chat(w, SELF_HARM);
    await settled();
    later(w, 23);
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toHaveLength(3);
    later(w, 2); // 25 hours after the first
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toEqual([COACH, COACH, LEAD, LEAD, TEAM, TEAM]);
    later(w, 23);
    await chat(w, SELF_HARM);
    await settled();
    expect(told(w)).toHaveLength(6);
  });

  it.each([
    ['the first ever', false],
    ['the first after a day', true],
  ])('A: two texts at the same moment tell each person once: %s', async (_n, before) => {
    const w = cast();
    if (before) {
      await chat(w, SELF_HARM);
      await settled();
      later(w, 25);
    }
    const [a, b] = await Promise.all([chat(w, SELF_HARM), post(w, EMERGENCY)]);
    await settled();
    expect([a.crisis_flag, b.crisis_flag]).toEqual([true, true]);
    const fresh = alertsOf(w).filter(
      (x) => Date.now() - (x.created_at as Date).getTime() < 3_600_000,
    );
    expect(fresh.map((x) => x.coach_id).sort()).toEqual([COACH, LEAD, TEAM, HALL_TEAM]);
    expect(w.inbox).toHaveLength(before ? 7 : 4);
    expect(pushesOf(w)).toHaveLength(before ? 7 : 4);
  });

  it("A: the photo's alert stays one for each photo, and neither kind counts for the other", async () => {
    const w = cast();
    const photo = photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', ORDINARY);
    await photo(w);
    await photo(w);
    await chat(w, SELF_HARM);
    await settled();
    await photo(w);
    await settled();
    expect(told(w, PHOTO)).toHaveLength(9);
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
  });
});

describe('what it holds', () => {
  it('7: no word of the text, no kind of danger and no name in the row, the inbox, the push or a log line', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...m: unknown[]) => void lines.push(m.join(' ')));
    }
    const w = cast();
    await chat(w, EMERGENCY);
    await post(w, EMERGENCY);
    await settled();
    expect(told(w)).toHaveLength(4);
    const all = JSON.stringify([
      w.mem.table('coachAlert'),
      w.inbox,
      pushesOf(w),
      lines,
    ]).toLowerCase();
    const words = [...EMERGENCY.split(/\W+/), ...POSTER_NAME.split(' ')].filter(
      (t) => t.length >= 4,
    );
    for (const t of [...words, classifySafety(EMERGENCY).matched!, 'emergency', 'self_harm']) {
      expect(all).not.toContain(t.toLowerCase());
    }
  });

  it("7, 8: the inbox row and the push have the photo's lines, open that alert, and link the place or the client", async () => {
    const w = cast();
    await post(w, SELF_HARM);
    await settled();
    const row = (who: string) => w.inbox.find((r) => r.user_id === who);
    const push = (who: string) => pushesOf(w).find((r) => r.user_id === who);
    const id = (who: string) => alertsOf(w).find((a) => a.coach_id === who)?.id;
    const tap = (who: string) => ({
      actionScreen: 'CoachSafetyAlert',
      actionParams: { alertId: id(who) },
    });
    const hall = `tgp://coach/space-alerts/community/${WS}`;
    expect(row(LEAD)).toMatchObject({ body: SPACE_INBOX, deep_link: hall, payload: tap(LEAD) });
    expect(push(LEAD)).toMatchObject({ body: SPACE_PUSH, data: { deepLink: hall, ...tap(LEAD) } });
    expect(row(COACH)).toMatchObject({
      body: CLIENT_INBOX,
      deep_link: `tgp://coach/clients/${POSTER}`,
      payload: tap(COACH),
    });
    expect(push(COACH)).toMatchObject({
      body: CLIENT_PUSH,
      data: { deepLink: `tgp://coach/clients/${POSTER}`, ...tap(COACH) },
    });
  });

  it('8: urgent and at once, at night and with Mute all on', async () => {
    const w = world({ at: NIGHT, prefs: { muted: true } });
    await chat(w, SELF_HARM);
    await settled();
    const sent = pushesOf(w).map((r) => [r.user_id, r.urgent, r.not_before, r.deferred_reason]);
    expect(sent.sort()).toEqual([COACH, TEAM].map((id) => [id, true, NIGHT, null]));
  });
});

describe('when', () => {
  it.each(PATHS.filter((p) => p.keyed && p.surface !== 'dm').map((p) => [p.id, p] as const))(
    '9: %s: a resend a day later alerts nobody again',
    async (_n, p) => {
      const w = cast();
      const key = randomUUID();
      await p.write(w, SELF_HARM, key);
      await settled();
      const first = told(w);
      expect(first.length).toBeGreaterThan(0);
      later(w, 25);
      expect((await p.write(w, SELF_HARM, key)).crisis_flag).toBe(true);
      await settled();
      expect(told(w)).toEqual(first);
    },
  );

  it('9: an edit of a text that matched before alerts nobody; the first edit that matches does', async () => {
    const w = cast();
    const m = w.stamp({ body: SELF_HARM });
    expect(answer(await w.chat.edit(poster, String(m.id), EMERGENCY)).crisis_flag).toBe(true);
    await settled();
    expect(told(w)).toEqual([]);
    await settledWrite(w, path('S2'), SELF_HARM);
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
  });

  it.each(each([...IN_SPACE, ...IN_HALL]))(
    '9: %s: a refused text alerts too, with nothing written',
    async (_n, way) => {
      const w = cast();
      expect(asSent(await settledWrite(w, way, REFUSED_MATCH))).toMatchObject({
        status: 422,
        body: { crisis_flag: true },
      });
      expect(told(w)).toEqual(
        IN_SPACE.includes(way) ? [COACH, LEAD, TEAM] : [COACH, LEAD, TEAM, HALL_TEAM],
      );
    },
  );

  it('9: the photo check alerted for the same send: the text does not alert again', async () => {
    const w = cast();
    const got = asSent(await photoRefused('CAPTION_NOT_ALLOWED', 'invalid_caption', SELF_HARM)(w));
    await settled();
    expect(got.body).toMatchObject({ code: 'CAPTION_NOT_ALLOWED', crisis_flag: true });
    expect(told(w, PHOTO)).toEqual([COACH, LEAD, TEAM]);
    expect(told(w)).toEqual([]);
  });

  it('9: the photo refused for another reason: the text alerts', async () => {
    const w = cast();
    await photoRefused('PHOTO_NOT_ALLOWED', 'invalid_image', SELF_HARM, false)(w);
    await settled();
    expect(told(w, PHOTO)).toEqual([]);
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
  });

  it('9: with photos off the text still alerts, for a plain text and for a refused caption edit; the photo does not', async () => {
    const w = cast();
    await captionEditRefused(SELF_HARM)(w);
    await settled();
    expect(told(w, PHOTO)).toEqual([]);
    expect(told(w)).toEqual([COACH, LEAD, TEAM]);
    const plain = cast();
    await chat(plain, SELF_HARM);
    await settled();
    expect(told(plain)).toEqual([COACH, LEAD, TEAM]);
  });

  it('10: the answer does not wait for the alert', async () => {
    const w = cast();
    w.coachAlert.create.mockImplementation(() => new Promise(() => undefined));
    expect((await chat(w, SELF_HARM)).crisis_flag).toBe(true);
    await settled();
    expect(w.coachAlert.create).toHaveBeenCalled();
  });

  it('10: a failed alert is one line by code with no id of a person, and stops neither the answer nor the others', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const w = cast();
    const create = w.coachAlert.create.getMockImplementation()!;
    w.coachAlert.create.mockImplementation(async (a) => {
      if (a.data.coach_id !== TEAM)
        throw Object.assign(new Error(`no write for ${POSTER}`), { code: 'P1001' });
      return create(a);
    });
    expect((await chat(w, SELF_HARM)).crisis_flag).toBe(true);
    await settled();
    expect(told(w)).toEqual([TEAM]);
    const lines = warn.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith('community.'));
    expect(lines).toEqual([
      expect.stringMatching(/^community\.safety_alert outcome=failed error=\w+ code=P1001$/),
    ]);
  });

  it('11: COMMUNITY_CRISIS_CHECK_ENABLED "false" ends the line and the alert', async () => {
    process.env.COMMUNITY_CRISIS_CHECK_ENABLED = 'false';
    const w = cast();
    for (const way of [...IN_SPACE, ...IN_HALL, path('S8')]) {
      expect(await settledWrite(w, way, SELF_HARM)).not.toHaveProperty('crisis_flag');
      expect(asSent(await settledWrite(w, way, REFUSED_MATCH)).body).not.toHaveProperty(
        'crisis_flag',
      );
    }
    expect(w.mem.table('coachAlert')).toEqual([]);
  });
});

describe('a private chat of two', () => {
  it('12: a direct message that matches: no crisis_flag and no alert, also with a resend', async () => {
    const w = cast();
    const key = randomUUID();
    for (let i = 0; i < 2; i += 1) {
      expect(await w.dms.send(poster, WS, MEMBER, SELF_HARM, key)).not.toHaveProperty(
        'crisis_flag',
      );
    }
    await settled();
    expect(w.messages.size).toBe(1);
    expect([w.mem.table('coachAlert'), w.inbox, pushesOf(w)]).toEqual([[], [], []]);
  });

  it("12: the word list still refuses it: today's 422 with nothing beside it", async () => {
    const w = cast();
    const refused = async (text: string) =>
      asSent(await w.dms.send(poster, WS, MEMBER, text).catch((e: unknown) => e));
    const match = await refused(REFUSED_MATCH);
    await settled();
    expect(match).toMatchObject({ status: 422, body: { code: 'community.content.rejected' } });
    expect(match.body).not.toHaveProperty('crisis_flag');
    const plain = await refused(REFUSED_ORDINARY);
    expect({ ...match.body, timestamp: null }).toEqual({ ...plain.body, timestamp: null });
    expect(w.messages.size).toBe(0);
    expect(w.mem.table('coachAlert')).toEqual([]);
  });
});
