/**
 * THREADS-BE: the parts that need no database. The routes and their guards, the wiring, what the send, the voice note
 * and the chat's page take, what a send writes with and without the new field, and that a wrong query reads nothing.
 * Which threads, numbers, lines and rows a person gets is SQL, proved live in test/rls/community-threads-rls.spec.ts.
 */
import { HttpStatus, RequestMethod, ValidationPipe } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import type { User } from '@prisma/client';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ROLES_KEY } from '../../../src/common/decorators/roles.decorator';
import type { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import { CommunityModule } from '../../../src/community/community.module';
import {
  CreateMessageDto,
  ListMessagesQueryDto,
} from '../../../src/community/dto/community-message.dto';
import type { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import type { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import type { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { threadOnly } from '../../../src/community/space-replies';
import { CommunityThreadsController } from '../../../src/community/threads/community-threads.controller';
import { CommunityThreadsService } from '../../../src/community/threads/community-threads.service';
import { CreateVoiceNoteDto } from '../../../src/community/voice/community-voice.dto';
import type { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';
import { type AccessWorld, accessWorld } from '../access/member-content-fixture';

const M = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('THREADS-BE: routes and wiring', () => {
  it('the three routes sit behind auth, the roles and the community switch', () => {
    const proto = CommunityThreadsController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, CommunityThreadsController)).toBe('community');
    expect(Reflect.getMetadata(GUARDS_METADATA, CommunityThreadsController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
      CommunityFeatureFlagGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, CommunityThreadsController)).toEqual([
      'student',
      'coach',
      'owner',
    ]);
    const route = (f: object) => [
      Reflect.getMetadata(METHOD_METADATA, f),
      Reflect.getMetadata(PATH_METADATA, f),
    ];
    expect(route(proto.list)).toEqual([RequestMethod.GET, 'me/threads']);
    expect(route(proto.replies)).toEqual([RequestMethod.GET, 'messages/:messageId/replies']);
    expect(route(proto.markRead)).toEqual([RequestMethod.POST, 'messages/:messageId/replies/read']);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.markRead)).toBe(HttpStatus.OK);
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, CommunityModule)).toContain(
      CommunityThreadsController,
    );
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CommunityModule)).toContain(
      CommunityThreadsService,
    );
  });

  it('a wrong query or body is 400 before anything is read', async () => {
    const read = jest.fn(() => {
      throw new Error('the database was reached');
    });
    const threads = new CommunityThreadsService(
      stub<PrismaService>({ $queryRaw: read }),
      stub<CommunityAccessService>({ findCohort: read }),
      stub<CommunitySafetyService>({}),
      stub<CommunityMessagesService>({}),
      stub<CommunityMessagesRepository>({ findById: read }),
    );
    const who = stub<User>({ id: 'user-kim' });
    const refused = { status: 400, response: { code: 'community.threads.invalid_query' } };
    for (const q of [
      { limit: '0' },
      { limit: '51' },
      { before: 'x' },
      { workspace_id: 'x' },
      { z: 1 },
    ])
      await expect(threads.list(who, q)).rejects.toMatchObject(refused);
    for (const q of [{ limit: '101' }, { after: 'x' }, { before: `1:${M}` }])
      await expect(threads.page(who, M, q)).rejects.toMatchObject(refused);
    for (const b of [undefined, {}, { message_id: 'x' }, { message_id: M, z: 1 }])
      await expect(threads.markRead(who, M, b)).rejects.toMatchObject(refused);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('THREADS-BE: "Also send to Everyone"', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const voice = {
    storage_key: 'key',
    duration_ms: 1000,
    bytes: 1000,
    mime_type: 'audio/mp4',
    parent_message_id: M,
  };

  it.each([
    ['a message', CreateMessageDto, { body: 'Words', parent_message_id: M }],
    ['a voice note', CreateVoiceNoteDto, voice],
  ] as const)('%s takes also_to_space as true or false only', async (_what, metatype, body) => {
    const take = (extra: object) =>
      pipe.transform({ ...body, ...extra }, { type: 'body', metatype });
    for (const also_to_space of [true, false])
      expect(await take({ also_to_space })).toMatchObject({ also_to_space });
    expect((await take({})).also_to_space).toBeUndefined();
    for (const also_to_space of ['false', 0, 'no'])
      await expect(take({ also_to_space })).rejects.toMatchObject({ status: 400 });
  });

  it('the page of a space takes view=channel and no other view', async () => {
    const take = (query: object) =>
      pipe.transform(query, { type: 'query', metatype: ListMessagesQueryDto });
    expect(await take({ view: 'channel' })).toMatchObject({ view: 'channel' });
    expect((await take({})).view).toBeUndefined();
    for (const view of ['thread', '', 'CHANNEL'])
      await expect(take({ view })).rejects.toMatchObject({ status: 400 });
  });

  it('left out it stands in the space; only a reply takes the field', () => {
    expect([undefined, null, true, false].map((also) => threadOnly(also, true))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect([undefined, null].map((also) => threadOnly(also, false))).toEqual([false, false]);
    for (const also of [true, false])
      expect(() => threadOnly(also, false)).toThrow(expect.objectContaining({ status: 400 }));
  });

  describe('a send', () => {
    let w: AccessWorld;
    /** The row as the store holds it. */
    const stored = (id: string) => w.db.table('communityMessage').find((m) => m.id === id);
    beforeEach(async () => {
      w = await accessWorld();
      Object.assign(w.db.table('communityCohort')[0], { replies_enabled: true, kind: 'chat' });
    });
    const say = async (to: string | undefined, also_to_space?: boolean | null) =>
      (
        await w.messages.send(
          w.viewer,
          w.cohortId,
          'Words',
          undefined,
          to,
          undefined,
          undefined,
          null,
          undefined,
          { also_to_space },
        )
      ).message;

    it('without the field writes and answers what it did; false says so in the row and in the answer', async () => {
      const first = await say(undefined);
      expect(stored(first.id)).toMatchObject({ body: 'Words' });
      expect(stored(first.id)).not.toHaveProperty('in_space');
      for (const also of [undefined, null, true]) {
        const sent = await say(first.id, also);
        expect(stored(sent.id)).toMatchObject({ parent_message_id: first.id });
        expect(stored(sent.id)).not.toHaveProperty('in_space');
        expect(sent).not.toHaveProperty('also_to_space');
      }
      const alone = await say(first.id, false);
      expect(stored(alone.id)).toMatchObject({ in_space: false });
      expect(alone).toMatchObject({ also_to_space: false, parent_message_id: first.id });
    });

    it('a first message with the field is 400 and writes nothing; a stranger reads the 404 of the space', async () => {
      const rows = () => w.db.table('communityMessage').length;
      const before = rows();
      for (const also of [true, false])
        await expect(say(undefined, also)).rejects.toMatchObject({ status: 400 });
      expect(rows()).toBe(before);
      const outsider = stub<User>(
        w.db.seed('user', { role: 'student', name: 'Out Side', coach_id: null }),
      );
      await expect(
        w.messages.send(
          outsider,
          w.cohortId,
          'Words',
          undefined,
          undefined,
          undefined,
          undefined,
          null,
          undefined,
          { also_to_space: false },
        ),
      ).rejects.toMatchObject({ status: 404 });
    });
  });
});
