/**
 * COMMUNITY-ACTIVITY-BE (agent alm; 203-D62, #203-E124): the parts of the Activity feed that need no database.
 * The feed's rules (access, author_stays, bans, blocks, left spaces, threads, the read marker) run in SQL and are
 * proved live in test/rls/community-activity-rls.spec.ts. Here: the routes' guards and roles, the module wiring,
 * the query and body checks (400 before any read), the 404 for a community the person cannot read, the excerpt and
 * cursor helpers, and the response contract the phone reads (COACH-COMMUNITY-ACTIVITY-M).
 */
import { HttpStatus, RequestMethod } from '@nestjs/common';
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
import { CommunityActivityController } from '../../../src/community/activity/community-activity.controller';
import {
  ACTIVITY_PAGE_DEFAULT,
  ActivityPageSchema,
  ActivityReadSchema,
  activityCursor,
  excerptOf,
  parseActivityCursor,
} from '../../../src/community/activity/community-activity.dto';
import { CommunityActivityModule } from '../../../src/community/activity/community-activity.module';
import { CommunityActivityService } from '../../../src/community/activity/community-activity.service';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import { CommunityModule } from '../../../src/community/community.module';
import { mentionsOn } from '../../../src/community/messages/community-message-mentions';
import type { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const OLIVE = stub<User>({ id: 'user-olive', role: 'student' });
const WS = '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b';
const MSG = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

/** A service whose database must not be reached (every call throws), or answers `spaces` for the scope read. */
function service(spaces: Array<{ id: string; workspace_id: string; left: boolean }> | null = null) {
  const calls: string[] = [];
  const prisma = {
    $queryRaw: jest.fn(async () => {
      calls.push('$queryRaw');
      if (spaces === null) throw new Error('the database was reached');
      return calls.length === 1 ? spaces : [];
    }),
    user: { findMany: jest.fn(async () => []) },
  };
  const safety = stub<CommunitySafetyService>({
    filterBlocked: async <T>(_v: string, rows: T[]) => rows,
  });
  return { svc: new CommunityActivityService(stub<PrismaService>(prisma), safety), calls };
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => ({ status: 200, code: 'ok' }),
    (e: { status?: number; getResponse?: () => { code?: string } }) => ({
      status: e.status ?? 500,
      code: e.getResponse?.().code ?? 'error',
    }),
  );

describe('COMMUNITY-ACTIVITY-BE: routes, wiring and contract', () => {
  it('GET /community/me/activity and POST /community/me/activity/read sit behind auth, roles and the community switch', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CommunityActivityController)).toBe(
      'community/me/activity',
    );
    expect(Reflect.getMetadata(GUARDS_METADATA, CommunityActivityController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
      CommunityFeatureFlagGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, CommunityActivityController)).toEqual([
      'student',
      'coach',
      'owner',
    ]);
    const proto = CommunityActivityController.prototype;
    expect(Reflect.getMetadata(METHOD_METADATA, proto.list)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PATH_METADATA, proto.list)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, proto.markRead)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(PATH_METADATA, proto.markRead)).toBe('read');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.markRead)).toBe(HttpStatus.OK);
  });

  it('the community module imports the activity module, which serves the controller', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, CommunityModule)).toContain(
      CommunityActivityModule,
    );
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, CommunityActivityModule)).toEqual([
      CommunityActivityController,
    ]);
  });

  it.each([
    ['an unknown filter', { filter: 'bogus' }],
    ['limit 0', { limit: '0' }],
    ['limit 51', { limit: '51' }],
    ['a limit that is not a number', { limit: 'x' }],
    ['a cursor without its id', { before: '1764590000000000' }],
    ['a cursor with a bad id', { before: '1764590000000000:nope' }],
    ['a workspace id that is not a uuid', { workspace_id: 'nope' }],
    ['an unknown key', { colour: 'green' }],
  ])(
    'GET with %s answers 400 community.activity.invalid_query before any read',
    async (_name, query) => {
      const { svc, calls } = service();
      expect(await failure(svc.list(OLIVE, query))).toEqual({
        status: 400,
        code: 'community.activity.invalid_query',
      });
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['a workspace id that is not a uuid', { workspace_id: 'nope' }],
    ['an unknown key', { up_to: 'now' }],
  ])('POST read with %s answers 400 before any write', async (_name, body) => {
    const { svc, calls } = service();
    expect(await failure(svc.markRead(OLIVE, body))).toEqual({
      status: 400,
      code: 'community.activity.invalid_query',
    });
    expect(calls).toEqual([]);
  });

  it('a community the person reads no space of answers 404 on both routes (never confirms it exists)', async () => {
    expect(await failure(service([]).svc.list(OLIVE, { workspace_id: WS }))).toEqual({
      status: 404,
      code: 'community.workspace.not_found',
    });
    expect(await failure(service([]).svc.markRead(OLIVE, { workspace_id: WS }))).toEqual({
      status: 404,
      code: 'community.workspace.not_found',
    });
  });

  it('a person with no community gets an empty page and a zero badge, with one read and no write', async () => {
    const { svc, calls } = service([]);
    expect(await svc.list(OLIVE, {})).toEqual({
      filter: 'all',
      items: [],
      next_before: null,
      unread_count: 0,
      mentions: mentionsOn(),
    });
    expect(calls).toEqual(['$queryRaw']);
    const empty = service([]);
    expect(await empty.svc.markRead(OLIVE, undefined)).toEqual({
      read_at: expect.any(String),
      unread_count: 0,
    });
    expect(empty.calls).toEqual(['$queryRaw']);
  });

  it('the excerpt is the first 120 characters of the words, whole emoji kept; a voice message or no words has none', () => {
    expect(excerptOf('text', 'a'.repeat(130))).toBe('a'.repeat(120));
    expect(excerptOf('text', `${'b'.repeat(119)}💪💪`)).toBe(`${'b'.repeat(119)}💪`);
    expect(excerptOf('image', 'Lunch')).toBe('Lunch');
    expect(excerptOf('image', null)).toBeNull();
    expect(excerptOf('text', '   ')).toBeNull();
    expect(excerptOf('voice', 'words')).toBeNull();
  });

  it('the cursor carries the row time in microseconds and its id, and reads back exactly', () => {
    const c = activityCursor({ us: '1764590000123456', id: MSG });
    expect(c).toBe(`1764590000123456:${MSG}`);
    expect(parseActivityCursor(c)).toEqual({ us: '1764590000123456', id: MSG });
    expect(parseActivityCursor(undefined)).toBeNull();
    expect(ACTIVITY_PAGE_DEFAULT).toBe(30);
  });

  it('the contract: a page and a read answer parse; an extra key or a fourth kind does not', () => {
    const item = {
      id: MSG,
      kind: 'reply',
      created_at: '2026-12-01T10:00:00.000Z',
      unread: true,
      workspace_id: WS,
      space: { id: WS, name: 'Everyone', kind: 'chat' },
      message: { kind: 'text', excerpt: 'Cottage cheese with fruit.', voice_duration_ms: null },
      thread_message_id: MSG,
      actor: { id: 'user-maya', name: 'Maya', is_coach: false, avatar_url: null },
    };
    const page = {
      filter: 'all',
      items: [item],
      next_before: null,
      unread_count: 3,
      mentions: true,
    };
    expect(ActivityPageSchema.parse(page)).toEqual(page);
    // COMMUNITY-MENTIONS-BE: every page says whether the Mentions filter is served.
    const { mentions: _served, ...unsaid } = page;
    expect(() => ActivityPageSchema.parse(unsaid)).toThrow();
    expect(() => ActivityPageSchema.parse({ ...page, total: 1 })).toThrow();
    expect(() =>
      ActivityPageSchema.parse({ ...page, items: [{ ...item, kind: 'reaction' }] }),
    ).toThrow();
    expect(
      ActivityPageSchema.parse({ ...page, items: [{ ...item, kind: 'mention' }] }).items[0].kind,
    ).toBe('mention');
    expect(() => ActivityPageSchema.parse({ ...page, unread_count: 100 })).toThrow();
    expect(
      ActivityReadSchema.parse({ read_at: '2026-12-01T10:00:00.000Z', unread_count: 0 }),
    ).toBeTruthy();
  });
});
