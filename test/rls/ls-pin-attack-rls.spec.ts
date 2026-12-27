// LS seat attack spec, never merged. Backend#1467 on a live database.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { ValidationPipe } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { CommunitySpacePinService } from '../../src/community/messages/community-space-pin.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CreateMessageDto, EditMessageDto } from '../../src/community/dto/community-message.dto';
import { PinMessageDto } from '../../src/community/dto/community-space-pin.dto';

const URL_ = process.env.TEST_DATABASE_URL as string;
const any = (x: unknown): any => x;
const mk = (n: number) =>
  Array.from({ length: n }, () => new PrismaClient({ datasources: { db: { url: URL_ } } }));

describe('LS attack on pins and titles', () => {
  const clients = mk(6);
  const p = clients[0];
  const access = new CommunityAccessService(any(p));
  const safety = new CommunitySafetyService(any(p));
  const chatOn = (db: PrismaClient) =>
    new CommunityMessagesService(
      new CommunityAccessService(any(db)),
      new CommunityMessagesRepository(any(db)),
      any({ broadcastCommunityEvent: async () => undefined }),
      any({}),
      new CommunitySafetyService(any(db)),
      any({ pushEnabled: () => false }),
      any({ check: async () => ({ result: 'ok', size: 1 }), publish: async () => undefined }),
    );
  const pinsOn = (db: PrismaClient) =>
    new CommunitySpacePinService(any(db), new CommunityAccessService(any(db)), new CommunitySafetyService(any(db)));
  const chat = chatOn(p);
  const pins = pinsOn(p);
  const spaces = new CommunityService(any(p), new CommunityRepository(any(p)), safety, access);
  const ws = randomUUID();
  const s1 = randomUUID();
  const s2 = randomUUID();
  const C = randomUUID();
  const D = randomUUID();
  const K = randomUUID();
  const V = randomUUID();
  const run = C.slice(0, 8);
  const u = (id: string, role: string, coach: string | null = null) => any({ id, role, coach_id: coach }) as User;
  const coach = u(C, 'coach');
  const k = u(K, 'student', C);
  const v = u(V, 'student', C);
  const say = async (who: User, body: string, extra: any = {}, to?: string, key: string | null = null, at = s1, on = chat) =>
    (await on.send(who, at, body, undefined, to, undefined, undefined, key, undefined, extra)).message;
  const first = async (who: User = v, at = s1) => {
    const page = any(await chat.list(who, at, {}));
    const whole = any(await spaces.getCohort(who, at));
    expect(whole.pinned).toEqual(page.pinned);
    return page.pinned;
  };
  const status = (w: Promise<unknown>) => w.then(() => 'ok', (e) => `${e.status ?? 'threw'} ${e.response?.code ?? JSON.stringify(e.response?.message ?? e.message)}`);

  beforeAll(async () => {
    for (const [id, name, role, c] of [[C, 'Coach', 'coach', null], [D, 'Dana', 'coach', null], [K, 'Kay', 'student', C], [V, 'Vic', 'student', C]] as const)
      await p.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id") VALUES (${id}, ${randomUUID()}, ${`ls-${id}`}, ${name}, ${role}::"Role", ${c})`;
    await p.$executeRaw`INSERT INTO community_workspaces(id,coach_id,name,slug,updated_at) VALUES (${ws}::uuid, ${C}, 'LS', ${`ls-${run}`}, now())`;
    for (const s of [s1, s2]) {
      await p.$executeRaw`INSERT INTO community_cohorts(id,workspace_id,name,kind,posting_policy,visibility,status,updated_at) VALUES (${s}::uuid, ${ws}::uuid, ${`LS ${s.slice(0, 4)}`}, 'chat','all','members','active',now())`;
      for (const m of [K, V])
        await p.$executeRaw`INSERT INTO community_memberships(id,workspace_id,cohort_id,user_id,role,status,updated_at) VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${s}::uuid, ${m}, 'student','active',now())`;
    }
  });
  afterAll(async () => { for (const c of clients) await c.$disconnect(); });

  it('A. a message whose time has microseconds (made by the database) can be pinned and is read', async () => {
    const out: unknown[] = [];
    for (const us of ['000001', '499999', '500500', '580999', '999999', '000999']) {
      const id = randomUUID();
      await p.$executeRawUnsafe(`INSERT INTO community_messages(id,created_at,workspace_id,cohort_id,scope,sender_id,body,updated_at) VALUES ('${id}', '2026-12-26 10:00:00.${us}+00', '${ws}', '${s1}', 'cohort', '${K}', 'us ${us}', now())`);
      const r = await pins.pin(coach, s1, id);
      out.push([us, r.pinned?.message_id === id, (await first())?.message_id === id]);
    }
    console.log('A', JSON.stringify(out));
    for (const [, a, b] of out as any) expect([a, b]).toEqual([true, true]);
  });

  it('B. edits: who may, what stays, and the pin shows the new title', async () => {
    const m = await say(coach, 'Body one', { title: 'Title one', pin: true });
    await chat.edit(coach, m.id, 'Body two');
    expect(await first()).toMatchObject({ title: 'Title one', excerpt: 'Body two' });
    const e = await chat.edit(coach, m.id, 'Body three', undefined, 'Title two');
    expect(e.message.title).toBe('Title two');
    expect(await first()).toMatchObject({ title: 'Title two', excerpt: 'Body three' });
    await chat.edit(coach, m.id, 'Body four', undefined, null);
    expect(await first()).toMatchObject({ title: null, excerpt: 'Body four' });
    const own = await say(k, 'Kay says');
    const reply = await say(coach, 'answer', {}, own.id);
    const res = {
      memberTitle: await status(chat.edit(k, own.id, 'x', undefined, 'Mine')),
      memberNull: await status(chat.edit(k, own.id, 'x', undefined, null)),
      coachOnMember: await status(chat.edit(coach, own.id, 'x', undefined, 'Coach title')),
      coachReplyTitle: await status(chat.edit(coach, reply.id, 'x', undefined, 'Coach title')),
      memberPost: await status(say(k, 'x', { title: 'Mine' })),
      memberPin: await status(say(k, 'x', { pin: true })),
      memberPinFalse: await status(say(k, 'x', { pin: false, title: null })),
      coachReplyPin: await status(say(coach, 'x', { pin: true }, own.id)),
      otherCoach: await status(say(u(D, 'coach'), 'x', { title: 'Mine', pin: true })),
      badWord: await status(say(coach, 'ordinary', { title: 'kill yourself', pin: true })),
    };
    console.log('B', JSON.stringify(res, null, 1));
    expect(await p.communityMessage.count({ where: { sender_id: K, title: { not: null } } })).toBe(0);
  });

  it('C. storm: pins, unpins, sends with a pin, deletes and removals at once; what is left on top is alive', async () => {
    const chats = clients.map(chatOn);
    const ps = clients.map(pinsOn);
    const seen: Record<string, number> = {};
    for (let round = 0; round < 12; round++) {
      const ms = await Promise.all([0, 1, 2, 3].map((i) => say(i % 2 ? k : coach, `r${round} ${i}`, i % 2 ? {} : { title: `T${i}`, pin: i === 0 })));
      const jobs = [
        ps[0].pin(coach, s1, ms[1].id), ps[1].pin(coach, s1, ms[2].id), ps[2].pin(coach, s1, ms[1].id),
        chats[3].remove(k, ms[1].id), chats[4].remove(coach, ms[2].id), round % 3 ? ps[5].pin(coach, s1, ms[3].id) : ps[5].unpin(coach, s1),
        chats[2].remove(coach, ms[3].id), say(coach, `new ${round}`, { title: 'New', pin: true }, undefined, randomUUID(), s1, chats[1]),
      ];
      for (const r of await Promise.allSettled(jobs)) {
        const key = r.status === 'fulfilled' ? 'ok' : `${any(r.reason).status ?? any(r.reason).code ?? r.reason}`;
        seen[key] = (seen[key] ?? 0) + 1;
      }
      const rows = await p.$queryRaw<any[]>`SELECT m.deleted_at, m.title FROM community_space_pins x LEFT JOIN community_messages m ON m.id = x.message_id AND m.cohort_id = x.cohort_id WHERE x.cohort_id = ${s1}::uuid`;
      expect(rows.length).toBeLessThanOrEqual(1);
      if (rows.length) { expect(rows[0]).toHaveProperty('deleted_at', null); expect(await first()).not.toBeNull(); } else expect(await first()).toBeNull();
    }
    console.log('C', JSON.stringify(seen));
    expect(Object.keys(seen).every((x) => ['ok', '404'].includes(x))).toBe(true);
  }, 120000);

  it('D. what the door lets in as a title', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const t = async (title: unknown, more: object = {}) =>
      pipe.transform({ body: 'words', title, ...more }, { type: 'body', metatype: CreateMessageDto }).then((d: any) => `ok ${JSON.stringify(d.title)?.slice(0, 40)} ${[...String(d.title ?? '')].length}`, (e) => `400 ${JSON.stringify(e.response.message)}`);
    const e = async (title: unknown) =>
      pipe.transform({ body: 'words', title }, { type: 'body', metatype: EditMessageDto }).then((d: any) => `ok ${JSON.stringify(d.title)}`, (x) => `400 ${JSON.stringify(x.response.message)}`);
    const q = async (b: unknown) => pipe.transform(b, { type: 'body', metatype: PinMessageDto }).then(() => 'ok', (x) => `400 ${JSON.stringify(x.response.message)}`);
    const out = {
      one: await t('A'), two: await t('Hi'), emoji160: await t('\u{1F4AA}'.repeat(160)), emoji161: await t('\u{1F4AA}'.repeat(161)), a161: await t('a'.repeat(161)),
      newline: await t('a\nb'), tab: await t('a\tb'), ls: await t('a\u2028b'), nul: await t('a\u0000b'), loneSurrogate: await t('ab\ud83d'), blanks: await t('      '), empty: await t(''),
      nbsp: await t('\u00a0\u00a0\u00a0'), zeroWidthOnly: await t('\u200b\u200b\u200b'), rtl: await t('\u202eabc'), number: await t(12345), array: await t(['ab']), object: await t({ a: 1 }), nul2: await t(null), undef: await t(undefined),
      pinString: await t('Hi', { pin: 'true' }), pinOne: await t('Hi', { pin: 1 }), pinNull: await t('Hi', { pin: null }), extra: await t('Hi', { pinned: true }),
      editNull: await e(null), editEmpty: await e(''), editUndef: await e(undefined),
      pinBody: await q({ message_id: randomUUID() }), pinNone: await q({}), pinBad: await q({ message_id: 'x' }), pinExtra: await q({ message_id: randomUUID(), x: 1 }),
    };
    console.log('D', JSON.stringify(out, null, 1));
    const m = await say(coach, 'w', { title: '\u{1F4AA}'.repeat(160), pin: true });
    expect([...(m.title as string)].length).toBe(160);
    expect((await first()).title).toBe(m.title);
  });

  it('E. older pages, a page asked with a wrong before, an empty space, the space next door', async () => {
    const m = await say(coach, 'On top', { pin: true });
    expect(any(await chat.list(v, s1, { before: new Date(Date.now() + 1000).toISOString() }))).not.toHaveProperty('pinned');
    expect(any(await chat.list(v, s1, { before: 'junk' })).pinned?.message_id).toBe(m.id);
    expect(await first(v, s2)).toBeNull();
    // the pinned message is far older than the first page
    await p.$executeRaw`UPDATE community_messages SET created_at = created_at WHERE id = ${m.id}::uuid`;
    for (let i = 0; i < 3; i++) await say(k, `later ${i}`);
    const page = any(await chat.list(v, s1, { limit: '2' }));
    expect(page.messages).toHaveLength(2);
    expect(page.pinned.message_id).toBe(m.id);
  });

  it('F. a removed or hidden message: the words of its pin and title are nowhere in what a client reads', async () => {
    const m = await say(coach, 'SECRETBODY', { title: 'SECRETTITLE', pin: true });
    const r = await say(k, 'an answer', {}, m.id);
    await chat.remove(coach, m.id);
    const text = JSON.stringify([await chat.list(v, s1, {}), await spaces.getCohort(v, s1), await chat.getOne(v, r.id)]);
    expect(text).not.toContain('SECRET');
    const row = await p.communityMessage.findFirstOrThrow({ where: { id: m.id } });
    expect([row.title, row.body]).toEqual([null, 'SECRETBODY']);
  });

  it('G. the coach whose space is archived, and a person who lost the space', async () => {
    const m = await say(coach, 'Archived later', { pin: true }, undefined, null, s2);
    await p.$executeRaw`UPDATE community_memberships SET status = 'removed' WHERE cohort_id = ${s2}::uuid AND user_id = ${K}`;
    console.log('G removed member', await status(chat.list(k, s2, {})), await status(spaces.getCohort(k, s2)), await status(pins.pin(k, s2, m.id)));
    await p.$executeRaw`UPDATE community_cohorts SET status = 'archived', archived_at = now() WHERE id = ${s2}::uuid`;
    console.log('G archived: client', await status(spaces.getCohort(v, s2)), 'coach post', await status(say(coach, 'x', {}, undefined, null, s2)), 'coach pin', await status(pins.pin(coach, s2, m.id)));
  });
});
