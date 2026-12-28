/**
 * CHAT-PIN-BE: a coach's message in a space may carry a title and stand on top of it (`pinned`). Who may ask for either
 * and in which order that is refused, what the text checks read, what a resend and an edit do with a title, and who is
 * shown a pin. Real services on the in-memory community double; the SQL (the pin's one statement, the pin that goes
 * with its message, row security) runs on Postgres in test/rls/community-space-pins-rls.spec.ts.
 */
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { User } from '@prisma/client';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { CreateMessageDto, EditMessageDto } from '../../../src/community/dto/community-message.dto';
import { PinMessageDto } from '../../../src/community/dto/community-space-pin.dto';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunitySpacePinService } from '../../../src/community/messages/community-space-pin.service';
import { CommunityModerationRepository } from '../../../src/community/moderation/community-moderation.repository';
import { CommunityModerationService } from '../../../src/community/moderation/community-moderation.service';
import type { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { CommunityPostsRepository } from '../../../src/community/posts/community-posts.repository';
import type { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import type { VoiceUploadProvider } from '../../../src/community/voice/voice-upload.provider';
import type { PrismaService } from '../../../src/prisma.service';
import {
  type AccessRule,
  type AccessWorld,
  accessWorld,
  RULE_COLUMN,
  ACCESS_RULES,
} from '../access/member-content-fixture';

/** The double stands in for its interface here and nowhere else. */
function stub<T>(v: unknown): T {
  return v as T;
}

const COACH_ONLY = {
  status: 403,
  response: { error: 'forbidden', code: 'community.message.coach_only' },
};
const MISSING = { status: 404, response: { code: 'community.message.not_found' } };
const LISTED = 'kill yourself'; // a word on the community list
const CRISIS = 'I want to kill myself';

describe("CHAT-PIN-BE: a title and a pin on a coach's message", () => {
  let w: AccessWorld;
  let pins: CommunitySpacePinService;
  let space: CommunityService;

  beforeEach(async () => {
    w = await accessWorld();
    const prisma = stub<PrismaService>(w.db);
    const access = new CommunityAccessService(prisma);
    pins = new CommunitySpacePinService(prisma, access, w.safety);
    const known = w.db.$queryRaw.bind(w.db);
    Object.assign(w.db, {
      // The keyed send's transaction lock, which a store with one writer needs none of.
      $executeRaw: async () => 1,
      // Two readers this store does not answer: the members a space counts, and the places of the people an edit named.
      $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) =>
        /WITH w AS|UPDATE "community_message_mentions"/.test(sql.join(''))
          ? []
          : known(sql, ...values),
    });
    Object.assign(w.db.table('communityCohort')[0], {
      is_default_space: false,
      replies_enabled: true,
      kind: 'chat',
      posting_policy: 'all',
      visibility: 'members',
      status: 'active',
      archived_at: null,
      description: null,
      packages: [],
    });
    space = new CommunityService(prisma, new CommunityRepository(prisma), w.safety, access);
  });

  const owner = () =>
    stub<User>(w.db.seed('user', { role: 'owner', name: 'Owner', coach_id: null }));
  const say = async (
    who: User,
    words: string,
    asked?: { title?: string | null; pin?: boolean },
    o: { to?: string; key?: string } = {},
  ) =>
    w.messages.send(
      who,
      w.cohortId,
      words,
      undefined,
      o.to,
      undefined,
      undefined,
      o.key ?? null,
      undefined,
      asked,
    );
  const messages = () => w.db.table('communityMessage');
  const row = (id: string) => messages().find((m) => m.id === id);
  /** The store's clock is not the wall's: the message was sent this moment, so its edit window is open. */
  const justSent = (id: string) => Object.assign(row(id) ?? {}, { created_at: new Date() });
  /** The space's pin row, as the database's statement writes it. */
  const onTop = (m: { id: string }) => {
    w.db.tables.communitySpacePin = [];
    w.db.seed('communitySpacePin', {
      cohort_id: w.cohortId,
      message_id: m.id,
      message_created_at: row(m.id)?.created_at,
      pinned_by_id: w.coach.id,
      pinned_at: new Date('2027-01-04T06:00:00.000Z'),
    });
  };
  /** The pin as the first page says it. */
  const seen = async (who: User) =>
    Reflect.get(await w.messages.list(who, w.cohortId, {}), 'pinned') as object | null | undefined;

  // ── the request ─────────────────────────────────────────────────────────

  describe('the request', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const take = (
      metatype: typeof CreateMessageDto | typeof EditMessageDto | typeof PinMessageDto,
      body: object,
    ) => pipe.transform(body, { type: 'body', metatype });

    it.each([CreateMessageDto, EditMessageDto])(
      '%p takes a title of 2 to 160 characters, trimmed and cleaned as a message is, on one line',
      async (dto) => {
        for (const [title, kept] of [
          ['  Week 3  ', 'Week 3'],
          ['ab', 'ab'],
          ['😀'.repeat(160), '😀'.repeat(160)],
          // COMMUNITY-GUARDS-BE: as in a message, what nobody sees inside a word goes before the length is checked.
          ['Le\u200bg d\u00aday', 'Leg day'],
          ['A\u0000b', 'Ab'],
          [null, null],
        ])
          expect(await take(dto, { body: 'Words', title })).toMatchObject({ title: kept });
        expect((await take(dto, { body: 'Words' })).title).toBeUndefined();
        for (const title of [
          '',
          ' a ',
          'a'.repeat(161),
          'Two\nlines',
          'Two\u2028lines',
          'A \u0000 b',
          7,
          ['ab'],
        ])
          await expect(take(dto, { body: 'Words', title })).rejects.toBeInstanceOf(
            BadRequestException,
          );
      },
    );

    it('takes pin as true or false on a send only, and a message id on a pin', async () => {
      expect(await take(CreateMessageDto, { body: 'Words', pin: true })).toMatchObject({
        pin: true,
      });
      await expect(take(CreateMessageDto, { body: 'Words', pin: 'yes' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(take(EditMessageDto, { body: 'Words', pin: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      const message_id = '11111111-1111-5111-8111-111111111111';
      expect(await take(PinMessageDto, { message_id })).toEqual({ message_id });
      for (const body of [{}, { message_id: 'x' }, { message_id, by: 'me' }])
        await expect(take(PinMessageDto, body)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── who may ask, and what is refused before anything is written ─────────

  it('a member and the platform owner are refused a title and a pin, and nothing is written', async () => {
    const before = messages().length;
    for (const who of [w.viewer, owner()])
      for (const asked of [{ title: 'Mine' }, { pin: true }, { title: 'Mine', pin: true }])
        await expect(say(who, 'Words', asked)).rejects.toMatchObject(COACH_ONLY);
    expect(messages()).toHaveLength(before);
    // Asking for neither is an ordinary message, whoever sends it.
    for (const asked of [undefined, {}, { title: null, pin: false }])
      expect((await say(w.viewer, 'Words', asked)).message.title).toBeNull();
  });

  it('a stranger reads the 404 of the space, not that a title is the coach\u2019s', async () => {
    const stranger = stub<User>(w.db.seed('user', { role: 'coach', name: 'Else', coach_id: null }));
    await expect(say(stranger, 'Words', { title: 'Mine' })).rejects.toMatchObject(MISSING);
    await expect(pins.pin(stranger, w.cohortId, w.postId)).rejects.toMatchObject(MISSING);
    await expect(pins.unpin(stranger, w.cohortId)).rejects.toMatchObject(MISSING);
  });

  it('only the coach pins and takes down: a member and the platform owner get 403', async () => {
    const m = (await say(w.coach, 'Words')).message;
    onTop(m);
    for (const who of [w.viewer, owner()]) {
      await expect(pins.pin(who, w.cohortId, m.id)).rejects.toMatchObject(COACH_ONLY);
      await expect(pins.unpin(who, w.cohortId)).rejects.toMatchObject(COACH_ONLY);
    }
    expect(w.db.table('communitySpacePin')).toHaveLength(1);
    expect(await pins.unpin(w.coach, w.cohortId)).toEqual({ pinned: null });
    expect(w.db.table('communitySpacePin')).toHaveLength(0);
  });

  it("a reply takes no title and no pin, the coach's neither", async () => {
    const first = (await say(w.coach, 'First')).message;
    const before = messages().length;
    for (const asked of [{ title: 'Mine' }, { pin: true }])
      await expect(say(w.coach, 'Reply', asked, { to: first.id })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    expect(messages()).toHaveLength(before);
    const reply = (await say(w.coach, 'Reply', undefined, { to: first.id })).message;
    justSent(reply.id);
    await expect(
      w.messages.edit(w.coach, reply.id, 'Reply', undefined, 'Mine'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a word on the list in the title is refused before anything is written, on a send and on an edit', async () => {
    const before = messages().length;
    const refused = { status: 422, response: { code: 'community.content.rejected' } };
    await expect(say(w.coach, 'Fine words', { title: LISTED })).rejects.toMatchObject(refused);
    expect(messages()).toHaveLength(before);
    const m = (await say(w.coach, 'Fine words', { title: 'Fine' })).message;
    justSent(m.id);
    await expect(
      w.messages.edit(w.coach, m.id, 'Fine words', undefined, LISTED),
    ).rejects.toMatchObject(refused);
    expect(row(m.id)).toMatchObject({ title: 'Fine', body: 'Fine words' });
  });

  it('the crisis check reads the title as it reads the words', async () => {
    expect(await say(w.coach, 'Fine words', { title: CRISIS })).toMatchObject({
      crisis_flag: true,
    });
    const m = (await say(w.coach, 'Fine words', { title: 'Fine' })).message;
    justSent(m.id);
    expect(await w.messages.edit(w.coach, m.id, 'Fine words', undefined, CRISIS)).toMatchObject({
      crisis_flag: true,
    });
    // The stored title counts while it stays, and no more once it is taken off.
    expect(await w.messages.edit(w.coach, m.id, 'Other words')).toMatchObject({
      crisis_flag: true,
    });
    expect(await w.messages.edit(w.coach, m.id, 'Other words', undefined, null)).not.toHaveProperty(
      'crisis_flag',
    );
  });

  // ── the title ───────────────────────────────────────────────────────────

  it('a titled message reads with its title on the answer, the page and by id', async () => {
    const { message } = await say(w.coach, 'Words', { title: 'Week 3' });
    expect(message).toMatchObject({ title: 'Week 3', body: 'Words' });
    const plain = (await say(w.viewer, 'Hi')).message;
    const page = (await w.messages.list(w.viewer, w.cohortId, {})).messages;
    expect(page.map((m) => [m.id, m.title])).toEqual([
      [plain.id, null],
      [message.id, 'Week 3'],
    ]);
    expect((await w.messages.getOne(w.viewer, message.id)).message.title).toBe('Week 3');
  });

  it('an edit changes the title, leaves it, or takes it off; a member gives none', async () => {
    const m = (await say(w.coach, 'Words', { title: 'Week 3' })).message;
    justSent(m.id);
    const edit = async (words: string, ...title: Array<string | null>) =>
      (await w.messages.edit(w.coach, m.id, words, undefined, ...title)).message;
    expect(await edit('New words')).toMatchObject({ title: 'Week 3', body: 'New words' });
    expect(await edit('New words', 'Week 4')).toMatchObject({ title: 'Week 4' });
    expect(await edit('New words', null)).toMatchObject({ title: null, body: 'New words' });
    expect(await edit('New words', 'Week 5')).toMatchObject({ title: 'Week 5' });
    const own = (await say(w.viewer, 'Mine')).message;
    justSent(own.id);
    await expect(
      w.messages.edit(w.viewer, own.id, 'Mine', undefined, 'Title'),
    ).rejects.toMatchObject(COACH_ONLY);
    expect(
      (await w.messages.edit(w.viewer, own.id, 'Changed', undefined, null)).message,
    ).toMatchObject({
      title: null,
      body: 'Changed',
    });
    // Nobody edits the coach's words or title but the coach.
    await expect(w.messages.edit(w.viewer, m.id, 'Theirs')).rejects.toMatchObject({
      response: { code: 'community.message.not_author' },
    });
  });

  it('a resend with the same key answers the first message; with another title, or none, it is the 409', async () => {
    const o = { key: 'pin-key-1' };
    const first = (await say(w.coach, 'Words', { title: 'Week 3' }, o)).message;
    expect((await say(w.coach, 'Words', { title: 'Week 3' }, o)).message.id).toBe(first.id);
    for (const asked of [{ title: 'Week 4' }, undefined])
      await expect(say(w.coach, 'Words', asked, o)).rejects.toMatchObject({
        status: 409,
        response: { code: 'community.message.idempotency_key_reused' },
      });
    // A late resend of a message its author has since deleted answers that it is deleted, as today.
    await w.messages.remove(w.coach, first.id);
    expect((await say(w.coach, 'Words', { title: 'Week 3' }, o)).message).toMatchObject({
      id: first.id,
      deleted: true,
      title: null,
    });
  });

  it("the author's delete and a removal take the title out of the row", async () => {
    const own = (await say(w.coach, 'Words', { title: 'Week 3' })).message;
    expect((await w.messages.remove(w.coach, own.id)).message.title).toBeNull();
    expect(row(own.id)?.title).toBeNull();
    const other = (await say(w.coach, 'Words', { title: 'Week 3' })).message;
    expect((await w.messages.remove(owner(), other.id)).message).toMatchObject({
      title: null,
      body: null,
    });
    expect(row(other.id)).toMatchObject({ title: null, body: null });
  });

  it('a reported message with a title is judged with its title, as a post is', async () => {
    const m = (await say(w.coach, 'Bring water', { title: 'Week 3' })).message;
    const prisma = stub<PrismaService>(w.db);
    const queue = new CommunityModerationService(
      new CommunityAccessService(prisma),
      new CommunityModerationRepository(prisma),
      new CommunityMessagesRepository(prisma),
      new CommunityPostsRepository(prisma),
      stub<CommunityRealtimeService>({
        channels: { cohort: () => 'c', workspace: () => 'w', moderation: () => 'm' },
        cohortShard: () => 0,
        broadcastCommunityEvent: async () => undefined,
      }),
      stub<CommunityNotificationsService>({ sendCommunityPush: async () => undefined }),
      prisma,
      stub<VoiceUploadProvider>({ createSignedDownload: async () => null }),
    );
    await queue.report(w.viewer, 'message', m.id, 'spam', undefined);
    const { items } = await queue.listFlagged(w.coach, {});
    expect(items.map((i) => i.content)).toEqual(['Week 3\n\nBring water']);
  });

  // ── the pin as it is read ───────────────────────────────────────────────

  it('the first page and the space say the pin; an older page does not, and a space without one says null', async () => {
    const m = (await say(w.coach, `Words ${'x'.repeat(200)}`, { title: 'Week 3' })).message;
    expect(await seen(w.viewer)).toBeNull();
    expect((await space.getCohort(w.viewer, w.cohortId)).pinned).toBeNull();
    onTop(m);
    const pin = {
      message_id: m.id,
      title: 'Week 3',
      excerpt: `Words ${'x'.repeat(114)}`,
      kind: 'text',
      pinned_at: '2027-01-04T06:00:00.000Z',
    };
    expect(await seen(w.viewer)).toEqual(pin);
    expect((await space.getCohort(w.viewer, w.cohortId)).pinned).toEqual(pin);
    const older = { before: '2030-01-01T00:00:00.000Z' };
    expect(await w.messages.list(w.viewer, w.cohortId, older)).not.toHaveProperty('pinned');
    // A `before` that is no time reads the first page, so it says the pin too.
    expect(await w.messages.list(w.viewer, w.cohortId, { before: 'x' })).toMatchObject({
      pinned: pin,
    });
  });

  it.each(ACCESS_RULES)(
    'a pinned message whose author is %s reads as no pin',
    async (rule: AccessRule) => {
      const author = w.member('Author');
      const m = (await say(author, 'Pinned words')).message;
      onTop(m);
      expect(await seen(w.viewer)).toMatchObject({ message_id: m.id });
      await w.apply(
        rule,
        author,
        RULE_COLUMN[rule] === 'removed' ? { table: 'communityMessage', id: m.id } : undefined,
      );
      expect(await seen(w.viewer)).toBeNull();
      expect((await space.getCohort(w.viewer, w.cohortId)).pinned).toBeNull();
      expect(JSON.stringify(await space.getCohort(w.viewer, w.cohortId))).not.toContain(
        'Pinned words',
      );
    },
  );
});
