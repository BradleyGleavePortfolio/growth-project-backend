/**
 * CRISIS-TEXT-BE (owner #200-S1 op 1), as COMMUNITY-ALERT-BE leaves it (owner #DYN-E66): one table over the 7 community
 * writes that store text a member typed (every caller of screenText). A text Roman's crisis check marks emergency or
 * self_harm, in any field, gives the poster's own answer `crisis_flag: true` and alerts the people who lead that place
 * and the poster's own coach once; anything else gives neither. Who is told, and how often, is in
 * community-text-alert.spec.ts; a direct message, which is not checked, is there too.
 *
 * Sample messages are stored ROT13-encoded (as community-content-filter.ts stores its terms) and are described,
 * never quoted. Rows run the real services, the real word list, the real classifier and the real notifications stack.
 */
import { randomUUID } from 'crypto';
import { Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import type { User } from '@prisma/client';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import * as photoCheck from '../../../src/community/images/community-photo-check';
import { classifySafety } from '../../../src/roman/guardrails/safety-router';
import {
  stub,
  SELF_HARM,
  EMERGENCY,
  ORDINARY,
  GYM_SUPPLEMENT,
  GYM_ACTIVITY,
  URGENT,
  EATING,
  REFUSED_TERM,
  REFUSED_MATCH,
  REFUSED_ORDINARY,
  COACH,
  TEAM,
  POSTER,
  MEMBER,
  SPACE,
  POSTER_NAME,
  type Row,
  world,
  type World,
  poster,
  answer,
  settled,
  pushesOf,
  PATHS,
  eachPath,
  eachKeyed,
  FIELDS,
  asSent,
} from './crisis-text-world';

// COMMUNITY-MENTIONS-BE-2 (fix 3): this suite's fakes are built for the mentions switch off, so it pins
// FEATURE_COMMUNITY_MENTIONS off (the All switches on check turns every switch on): saved, removed, put back.
const mentionsWas = process.env.FEATURE_COMMUNITY_MENTIONS;
beforeEach(() => void delete process.env.FEATURE_COMMUNITY_MENTIONS);
afterAll(() => {
  if (mentionsWas === undefined) delete process.env.FEATURE_COMMUNITY_MENTIONS;
  else process.env.FEATURE_COMMUNITY_MENTIONS = mentionsWas;
});

const SWITCH = 'COMMUNITY_CRISIS_CHECK_ENABLED';
beforeEach(() => {
  delete process.env[SWITCH];
  delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env[SWITCH];
});

/** The poster's own coach (who runs the community) and the team of the space: one row and one urgent push each. */
const expectOneAlertEach = (w: World, kind = 'community_text_safety') => {
  expect(w.inbox.map((r) => r.user_id).sort()).toEqual([COACH, TEAM]);
  expect(
    w.inbox.every((r) => r.kind === NotificationKind.COACH_ALERT && r.channel === 'inapp'),
  ).toBe(true);
  expect(w.inbox.every((r) => (r.payload as Row).alertType === kind)).toBe(true);
  expect(
    pushesOf(w)
      .map((p) => p.user_id)
      .sort(),
  ).toEqual([COACH, TEAM]);
  expect(
    pushesOf(w).every((p) => p.urgent === true && p.kind === NotificationKind.COACH_ALERT),
  ).toBe(true);
};
const expectNoAlert = (w: World) => {
  expect(w.inbox).toEqual([]);
  expect(pushesOf(w)).toEqual([]);
};

// ─── The samples are what they say ───────────────────────────────────────────────────────

describe('the samples', () => {
  it.each([
    ['the self-harm sample', SELF_HARM, 'self_harm'],
    ['the emergency sample', EMERGENCY, 'emergency'],
    ['the urgent-symptoms sample', URGENT, 'urgent_symptoms'],
    ['the eating-disorder sample', EATING, 'eating_disorder_risk'],
  ])('%s has its class', (_n, text, cls) => expect(classifySafety(text).class).toBe(cls));

  it.each([
    ['supplement talk', GYM_SUPPLEMENT],
    ['activity talk', GYM_ACTIVITY],
    ['ordinary chat', ORDINARY],
  ])('%s is not a crisis class', (_n, text) => {
    expect(['emergency', 'self_harm']).not.toContain(classifySafety(text).class);
  });

  it('the refused samples are refused by the word list and the crisis sample still matches', async () => {
    const w = world();
    expect(() => w.safety.screenText(POSTER, null, [REFUSED_ORDINARY])).toThrow(
      UnprocessableEntityException,
    );
    expect(['emergency', 'self_harm']).toContain(classifySafety(REFUSED_MATCH).class);
  });
});

// ─── A. Every path ───────────────────────────────────────────────────────────────────────

describe('A. a matching text is stored and alerts once; an ordinary text is untouched', () => {
  it.each(eachPath)(
    '%s: a match is stored, the answer has the flag, one row and one urgent push per recipient',
    async (_n, p) => {
      const w = world();
      const before = p.stored(w);
      const a = await p.write(w, SELF_HARM);
      await settled();
      expect(a.crisis_flag).toBe(true);
      expect(p.stored(w)).toBeGreaterThan(before);
      expectOneAlertEach(w);
    },
  );

  it.each(eachPath)('%s: the emergency class alerts too', async (_n, p) => {
    const w = world();
    const a = await p.write(w, EMERGENCY);
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectOneAlertEach(w);
  });

  it.each(FIELDS)('%s alone is enough', async (_n, p, f) => {
    const w = world();
    const a = await f.write(w, SELF_HARM);
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectOneAlertEach(w);
  });

  it.each(eachPath)('%s: an ordinary text gets no field, no row, no push', async (_n, p) => {
    const w = world();
    const a = await p.write(w, ORDINARY);
    await settled();
    expect(a).not.toHaveProperty('crisis_flag');
    expectNoAlert(w);
  });

  it.each(eachPath)('%s: the answer is the ordinary answer plus the one key', async (_n, p) => {
    const ordinary = await p.write(world(), ORDINARY);
    const matching = await p.write(world(), SELF_HARM);
    expect(Object.keys(matching).sort()).toEqual([...Object.keys(ordinary), 'crisis_flag'].sort());
  });
});

// ─── B. Negatives by kind ────────────────────────────────────────────────────────────────

describe('B. negatives by kind: no flag and no alert', () => {
  const KINDS = [
    ['supplement talk', GYM_SUPPLEMENT],
    ['activity talk', GYM_ACTIVITY],
    ['urgent symptoms', URGENT],
    ['eating disorder risk', EATING],
  ] as const;
  const table = PATHS.flatMap((p) => KINDS.map(([kind, text]) => [p.id, kind, p, text] as const));
  it.each(table)('%s, %s', async (_n, _k, p, text) => {
    const w = world();
    const a = await p.write(w, text);
    await settled();
    expect(a).not.toHaveProperty('crisis_flag');
    expectNoAlert(w);
  });
});

// ─── C. Who sees it ──────────────────────────────────────────────────────────────────────

describe("C. the field exists only on the write's own answer", () => {
  it.each(eachPath)(
    '%s: the stored row, the realtime event and the push to other members carry no field and no flag',
    async (_n, p) => {
      const w = world();
      await p.write(w, SELF_HARM);
      await settled();
      const elsewhere = JSON.stringify({
        rows: [...w.messages.values(), ...w.postRows.values()],
        realtime: w.realtime.broadcastCommunityEvent.mock.calls,
        member: w.memberPush.sendCommunityPush.mock.calls,
      });
      expect(elsewhere).not.toContain('crisis_flag');
    },
  );

  it('S1: GET and list for that row equal an ordinary row, the poster reading too', async () => {
    const w = world();
    jest
      .spyOn(w.safety, 'filterBlocked')
      .mockImplementation(async (_v: string, rows: unknown[]) => rows as never);
    jest.spyOn(w.safety, 'assertVisibleTo').mockResolvedValue(undefined);
    const sent = answer(await w.chat.send(poster, SPACE, SELF_HARM));
    const id = (sent.message as Row).id as string;
    const one = answer(await w.chat.getOne(poster, id));
    expect(one).not.toHaveProperty('crisis_flag');
    expect(one.message).not.toHaveProperty('crisis_flag');
    const list = answer(await w.chat.list(poster, SPACE, {}));
    expect((list.messages as Row[]).map((m) => m.id)).toEqual([id]);
    expect(JSON.stringify(list)).not.toContain('crisis_flag');
    expect(Object.keys(one)).toEqual(['message']);
  });

  it('crisis_flag is written only by the safety service and let through only by the error allowlist', () => {
    const SRC = join(__dirname, '../../../src');
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) => {
        const p = join(d, f);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
      });
    const holders = walk(SRC)
      .filter((f) => !/\.spec\.ts$/.test(f) && readFileSync(f, 'utf8').includes('crisis_flag'))
      .map((f) => relative(SRC, f))
      .sort();
    // Each write's return type names the key; no row view, DTO, schema, realtime or push file does.
    expect(holders).toEqual(
      [
        'community/challenges/community-challenges.service.ts',
        'community/community.service.ts',
        'community/messages/community-messages.service.ts',
        'community/posts/community-posts.service.ts',
        'community/safety/community-safety.service.ts',
        'filters/error-details.ts',
      ].sort(),
    );
  });
});

// ─── D. Send once ────────────────────────────────────────────────────────────────────────

describe('D. send once', () => {
  it.each(eachKeyed)(
    '%s: the same key twice answers the field again and alerts once',
    async (_n, p) => {
      const w = world();
      const key = randomUUID();
      const first = await p.write(w, SELF_HARM, key);
      const again = await p.write(w, SELF_HARM, key);
      await settled();
      expect(first.crisis_flag).toBe(true);
      expect(again.crisis_flag).toBe(true);
      expectOneAlertEach(w);
    },
  );

  it.each(eachKeyed)('%s: a race that lands on replayed is the same', async (_n, p) => {
    const w = world();
    // Only a post has a title here: a message with another title than the first send's is a 409 (CHAT-PIN-BE).
    w.race.landed =
      p.surface === 'post' ? { title: SELF_HARM, body: ORDINARY } : { body: SELF_HARM };
    const a = await p.write(w, SELF_HARM, randomUUID());
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectNoAlert(w);
  });

  it.each(eachKeyed)(
    '%s: no key, a second send the same day alerts nobody again',
    async (_n, p) => {
      const w = world();
      await p.write(w, SELF_HARM, null);
      await settled();
      const again = await p.write(w, SELF_HARM, null);
      await settled();
      expect(again.crisis_flag).toBe(true);
      expectOneAlertEach(w);
    },
  );
});

// ─── E. Edits ────────────────────────────────────────────────────────────────────────────

describe('E. edits', () => {
  const editChat = async (w: World, from: string, to: string) => {
    const m = w.stamp({ body: from });
    return answer(await w.chat.edit(poster, String(m.id), to));
  };
  const editPost = async (
    w: World,
    from: [string, string],
    to: { title?: string; body?: string },
  ) => answer(await w.posts.edit(poster, w.seedPost(from[0], from[1]), to));

  it.each([
    ['S2', (w: World, a: string, b: string) => editChat(w, a, b)],
    ['S4', (w: World, a: string, b: string) => editPost(w, [ORDINARY, a], { body: b })],
  ] as const)('%s: ordinary to matching: field and one alert', async (_n, edit) => {
    const w = world();
    const a = await edit(w, ORDINARY, SELF_HARM);
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectOneAlertEach(w);
  });

  it.each([
    ['S2', (w: World, a: string, b: string) => editChat(w, a, b)],
    ['S4', (w: World, a: string, b: string) => editPost(w, [ORDINARY, a], { body: b })],
  ] as const)('%s: matching to matching: field, no new alert', async (_n, edit) => {
    const w = world();
    const a = await edit(w, SELF_HARM, EMERGENCY);
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectNoAlert(w);
  });

  it.each([
    ['S2', (w: World, a: string, b: string) => editChat(w, a, b)],
    ['S4', (w: World, a: string, b: string) => editPost(w, [ORDINARY, a], { body: b })],
  ] as const)('%s: matching to ordinary: neither', async (_n, edit) => {
    const w = world();
    const a = await edit(w, SELF_HARM, ORDINARY);
    await settled();
    expect(a).not.toHaveProperty('crisis_flag');
    expectNoAlert(w);
  });

  it('S4: a title-only edit on a matching body carries the field and alerts nobody new', async () => {
    const w = world();
    const a = await editPost(w, [ORDINARY, SELF_HARM], { title: 'Monday crew' });
    await settled();
    expect(a.crisis_flag).toBe(true);
    expectNoAlert(w);
  });

  it('S4: the word list still reads only what was sent: an untouched refused body does not refuse a title edit', async () => {
    const w = world();
    const a = await editPost(w, ['Monday', `${ORDINARY} ${REFUSED_TERM}`], { title: 'Tuesday' });
    await settled();
    expect(a).not.toHaveProperty('crisis_flag');
  });

  it('S2: the edit window refuses after the word list, and a window refusal carries neither', async () => {
    const w = world();
    const m = w.stamp({ body: ORDINARY, created_at: new Date(Date.now() - 6 * 60_000) });
    await expect(w.chat.edit(poster, String(m.id), SELF_HARM)).rejects.toMatchObject({
      response: { code: 'community.message.edit_window_closed' },
    });
    await settled();
    expect(JSON.stringify([...w.messages.values()])).not.toContain('crisis_flag');
    expectNoAlert(w);
  });

  it('S2: not the author: refused, neither', async () => {
    const w = world();
    const m = w.stamp({ body: ORDINARY, sender_id: MEMBER });
    await expect(w.chat.edit(poster, String(m.id), SELF_HARM)).rejects.toMatchObject({
      response: { code: 'community.message.not_author' },
    });
    await settled();
    expectNoAlert(w);
  });

  it('S4: not the author: refused, neither', async () => {
    const w = world();
    const id = w.seedPost(ORDINARY, ORDINARY);
    w.postRows.get(id)!.author_id = MEMBER;
    await expect(w.posts.edit(poster, id, { body: SELF_HARM })).rejects.toMatchObject({
      response: { code: 'community.post.not_author' },
    });
    await settled();
    expectNoAlert(w);
  });

  it("S2: word list refusal outside the window is main's order: 422 with the flag and one alert", async () => {
    const w = world();
    const m = w.stamp({ body: ORDINARY, created_at: new Date(Date.now() - 6 * 60_000) });
    await expect(w.chat.edit(poster, String(m.id), REFUSED_MATCH)).rejects.toMatchObject({
      response: { code: 'community.content.rejected', crisis_flag: true },
    });
    await settled();
    expectOneAlertEach(w);
  });
});

describe('F. refused text stays refused', () => {
  it.each(eachPath)(
    '%s: a matching text the word list refuses: 422, nothing stored, the flag beside the keys, one alert',
    async (_n, p) => {
      const w = world();
      const before = p.stored(w);
      let caught: unknown;
      await p.write(w, REFUSED_MATCH).catch((e: unknown) => {
        caught = e;
      });
      await settled();
      const { status, body } = asSent(caught);
      expect(status).toBe(422);
      expect(body).toMatchObject({
        code: 'community.content.rejected',
        error: 'content_rejected',
        crisis_flag: true,
      });
      expect(typeof body.message).toBe('string');
      expect(p.stored(w)).toBe(before);
      expectOneAlertEach(w);
    },
  );

  it.each(eachPath)(
    "%s: an ordinary refused text is today's 422, no flag, no alert",
    async (_n, p) => {
      const w = world();
      let caught: unknown;
      await p.write(w, REFUSED_ORDINARY).catch((e: unknown) => {
        caught = e;
      });
      await settled();
      const { status, body } = asSent(caught);
      expect(status).toBe(422);
      expect(body.code).toBe('community.content.rejected');
      expect(body).not.toHaveProperty('crisis_flag');
      expectNoAlert(w);
    },
  );

  describe('a photo refused on a matching caption', () => {
    const ON = { FEATURE_COMMUNITY_IMAGES: 'true', VOICE_KEY_SIGNING_SECRET: 'crisis-test-secret' };
    beforeEach(() => Object.assign(process.env, ON));
    afterEach(() => {
      for (const k of Object.keys(ON)) delete process.env[k];
    });
    const key = (_w: World) => {
      // The real key check is covered by community-photo-check.e2e.spec.ts; this table reaches the refusal.
      return jest
        .requireActual<
          typeof import('../../../src/community/images/community-image-store')
        >('../../../src/community/images/community-image-store')
        .mintImageKey(POSTER, SPACE);
    };
    it.each([
      ['PHOTO_NOT_ALLOWED', 'invalid_image'],
      ['CAPTION_NOT_ALLOWED', 'invalid_caption'],
    ])(
      'S1 %s: stays a 422 with its own code, the flag beside it, one alert; nothing stored',
      async (code, error) => {
        const w = world();
        jest.spyOn(photoCheck, 'assertPhotoAllowed').mockImplementation(async (..._a) => {
          const onSelfHarm = _a[6];
          await onSelfHarm?.();
          throw new UnprocessableEntityException({ error, code });
        });
        let caught: unknown;
        await w.chat
          .send(poster, SPACE, SELF_HARM, undefined, undefined, {
            key: key(w),
            width: 10,
            height: 10,
          })
          .catch((e: unknown) => {
            caught = e;
          });
        await settled();
        const { status, body } = asSent(caught);
        expect(status).toBe(422);
        expect(body).toMatchObject({ code, crisis_flag: true });
        expect(w.messages.size).toBe(0);
        expectOneAlertEach(w, 'community_photo_safety'); // the photo's own alert, and no second one for the text
      },
    );

    it('S2: a refused caption edit with a matching text does the same', async () => {
      const w = world();
      jest.spyOn(photoCheck, 'assertCaptionAllowed').mockImplementation(async () => {
        throw new UnprocessableEntityException({
          error: 'invalid_caption',
          code: 'CAPTION_NOT_ALLOWED',
        });
      });
      const m = w.stamp({ body: ORDINARY, kind: 'image' });
      let caught: unknown;
      await w.chat.edit(poster, String(m.id), SELF_HARM).catch((e: unknown) => {
        caught = e;
      });
      await settled();
      expect(asSent(caught).body).toMatchObject({ code: 'CAPTION_NOT_ALLOWED', crisis_flag: true });
      expect(w.messages.get(String(m.id))!.body).toBe(ORDINARY);
      expectOneAlertEach(w);
    });

    it('S1: the photo check being unavailable is not a refusal: 503, no field, no alert', async () => {
      const w = world();
      jest.spyOn(photoCheck, 'assertPhotoAllowed').mockImplementation(async () => {
        throw new ServiceUnavailableException({
          error: 'unavailable',
          code: 'PHOTO_CHECK_UNAVAILABLE',
        });
      });
      let caught: unknown;
      await w.chat
        .send(poster, SPACE, SELF_HARM, undefined, undefined, {
          key: key(w),
          width: 10,
          height: 10,
        })
        .catch((e: unknown) => {
          caught = e;
        });
      await settled();
      expect(asSent(caught).status).toBe(503);
      expect(asSent(caught).body).not.toHaveProperty('crisis_flag');
      expectNoAlert(w);
    });

    it('S1: a clean photo with a matching caption is stored with the field and alerts once', async () => {
      const w = world();
      jest.spyOn(photoCheck, 'assertPhotoAllowed').mockResolvedValue(undefined);
      const a = answer(
        await w.chat.send(poster, SPACE, SELF_HARM, undefined, undefined, {
          key: key(w),
          width: 10,
          height: 10,
        }),
      );
      await settled();
      expect(a.crisis_flag).toBe(true);
      expectOneAlertEach(w);
    });
  });
});

// ─── G. Alert content ────────────────────────────────────────────────────────────────────

describe('G. the alert', () => {
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length >= 4);
  it.each(eachPath)(
    '%s: no row, push or payload holds a word of the text, the pattern, the class or a name',
    async (_n, p) => {
      const w = world();
      await p.write(w, EMERGENCY);
      await settled();
      const rendered = JSON.stringify({
        inbox: w.inbox,
        pushes: pushesOf(w).map((r) => ({
          title: r.title,
          body: r.body,
          data: r.data,
          context: r.context,
        })),
      }).toLowerCase();
      for (const t of words(EMERGENCY)) expect(rendered).not.toContain(t);
      expect(rendered).not.toContain(classifySafety(EMERGENCY).matched!.toLowerCase());
      expect(rendered).not.toContain('self_harm');
      expect(rendered).not.toContain('emergency');
      expect(rendered).not.toContain(POSTER_NAME.split(' ')[0].toLowerCase());
      expect(rendered).not.toContain(POSTER_NAME.split(' ')[1].toLowerCase());
    },
  );
});

// ─── H. Failure ──────────────────────────────────────────────────────────────────────────

describe('H. a failed inbox row or push never fails the write', () => {
  it.each([
    ['createNotification throws', { failNotification: true }, 'inapp'],
    ['sendPush throws', { failPush: true }, 'push'],
  ] as const)(
    '%s: the write answers with the field; one line for each alert, by code: no text and no id of a person',
    async (_n, o, step) => {
      const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const w = world(o);
      const a = answer(await w.chat.send(poster, SPACE, SELF_HARM));
      await settled();
      expect(a.crisis_flag).toBe(true);
      const lines = log.mock.calls
        .map(([m]) => String(m))
        .filter((m) => m.startsWith('CoachAlertEmitter'));
      expect(lines).toHaveLength(2);
      for (const { id } of w.mem.table('coachAlert')) {
        const line = new RegExp(
          `^CoachAlertEmitter ${step} failed for alert=${String(id)} error=\\w+$`,
        );
        expect(lines.filter((m) => line.test(m))).toHaveLength(1);
      }
    },
  );
});

// ─── I. Both fields, the switch ──────────────────────────────────────────────────────────

describe('I. together with High alert, and the switch', () => {
  it("a coach's High alert send that matches has both fields, and a coach's own text alerts nobody", async () => {
    process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
    const w = world();
    const spacePush = {
      highAlertAllowance: jest.fn(async () => ({ used_today: 0, limit: 3, reach: 7 })),
      markHighAlert: jest.fn(async () => undefined),
    };
    Object.assign(w.chat as unknown as Row, { spacePush });
    const coach = stub<User>({ id: COACH, role: 'coach' });
    const a = answer(
      await w.chat.send(coach, SPACE, SELF_HARM, undefined, undefined, undefined, true),
    );
    await settled();
    expect(a.high_alert_reach).toBe(7);
    expect(a.crisis_flag).toBe(true);
    expectNoAlert(w);
  });

  it.each(eachPath)('%s: switch "false": a match reads as main', async (_n, p) => {
    process.env[SWITCH] = 'false';
    const w = world();
    const a = await p.write(w, SELF_HARM);
    await settled();
    expect(a).not.toHaveProperty('crisis_flag');
    expectNoAlert(w);
  });

  it.each(eachPath)(
    '%s: switch "false": a refused text is today\'s 422 with no flag',
    async (_n, p) => {
      process.env[SWITCH] = 'false';
      const w = world();
      let caught: unknown;
      await p.write(w, REFUSED_MATCH).catch((e: unknown) => {
        caught = e;
      });
      await settled();
      expect(asSent(caught).body).not.toHaveProperty('crisis_flag');
      expect(asSent(caught).status).toBe(422);
      expectNoAlert(w);
    },
  );

  it('any other value leaves it on', () => {
    process.env[SWITCH] = 'true';
    const w = world();
    expect(w.safety.screenText(POSTER, null, [SELF_HARM]).flag).toBe(true);
    process.env[SWITCH] = '0';
    expect(w.safety.screenText(POSTER, null, [SELF_HARM]).flag).toBe(true);
  });
});

// ─── J. Speed ────────────────────────────────────────────────────────────────────────────

describe('J. speed', () => {
  // Read as the community reads it, as a post. The lists of Roman's own chat have their limit in roman-red-flags-speed.spec.ts.
  it('classifySafety on a 20,000-character ordinary body stays under the 100 ms planning number', () => {
    const body = `${ORDINARY}. `.repeat(Math.ceil(20_000 / (ORDINARY.length + 2))).slice(0, 20_000);
    const runs = 5;
    let worst = 0;
    for (let i = 0; i < runs; i += 1) {
      const t0 = process.hrtime.bigint();
      expect(classifySafety(body, '', 'post').class).toBe('normal');
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      worst = Math.max(worst, ms);
    }
    process.stdout.write(
      `CRISIS-TEXT-BE J: classifySafety 20000 chars worst of ${runs}: ${worst.toFixed(2)} ms\n`,
    );
    expect(worst).toBeLessThan(100);
  });
});

describe('FIX-1232R1 L1. a stored write alerts before any later step can throw', () => {
  const coach = stub<User>({ id: POSTER, role: 'coach' });
  const L1: Array<[string, (w: World) => void, (w: World, key: string) => Promise<unknown>]> = [
    [
      'S1, markHighAlert throws',
      (w) => {
        process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
        const spacePush = {
          highAlertAllowance: jest.fn(async () => ({ used_today: 0, limit: 3, reach: 7 })),
          markHighAlert: jest.fn(async () => {
            throw new Error('mark failed');
          }),
        };
        Object.assign(w.chat as unknown as Row, { spacePush });
      },
      (w, key) => w.chat.send(coach, SPACE, SELF_HARM, undefined, undefined, undefined, true, key),
    ],
    [
      'S1, markCohortClientMessagesReplied throws for a coach sender',
      (w) => {
        w.messageRepo.markCohortClientMessagesReplied = jest.fn(async () => {
          throw new Error('stamp failed');
        });
      },
      (w, key) =>
        w.chat.send(coach, SPACE, SELF_HARM, undefined, undefined, undefined, undefined, key),
    ],
    [
      'S5, readersOf throws',
      (w) => {
        w.postRows.get(w.POST)!.author_id = MEMBER;
        w.access.readersOf = jest.fn(async () => {
          throw new Error('readers failed');
        });
      },
      (w, key) => w.posts.addComment(poster, w.POST, SELF_HARM, key),
    ],
  ];
  it.each(L1)(
    '%s: the row is stored, the request errors as today, the alert is out; a keyed resend replays and alerts nobody again',
    async (_n, arrange, write) => {
      const w = world();
      arrange(w);
      const key = randomUUID();
      await expect(write(w, key)).rejects.toThrow();
      await settled();
      expect(w.messages.size).toBe(1);
      expectOneAlertEach(w);
      const again = answer(await write(w, key).catch(() => ({ resend: 'failed' })));
      await settled();
      expect(again.crisis_flag).toBe(true);
      expect(w.messages.size).toBe(1);
      expectOneAlertEach(w);
    },
  );
});
