/**
 * DM-PARITY-READ-BE (owner 203-D67, #ALM-E56: "DM's should be as close to spaces as possible"), DM-PARITY plan row
 * DM-PARITY-READ-BE, the server half for S3 (client to client DMs) and S4 (the coach's community DMs): a read line
 * per person and DM, as space chat's read line (src/community/space-reads/community-space-reads.service.ts):
 *   - GET  community/workspaces/:workspaceId/dms/:recipientId/read  -> { last_read_at, last_read_message_id };
 *   - POST community/workspaces/:workspaceId/dms/:recipientId/read  { message_id } -> 200, the line as it stands;
 *   - both behind every DM route's guards, so DMs off (FEATURE_COMMUNITY_DM unset) answers 503;
 *   - both run the DM read rule first (a block either way is its 403, a pair the rule does not open its 404);
 *   - POST's message is a live message of this DM, else the message 404 (no new codes);
 *   - GET .../dms gives each thread an optional unread_count; POST .../dms answers as before.
 * Runs on the in-memory Prisma double through the KT-2 access fixture (test/community/access/member-content-fixture.ts)
 * and a small Nest app for the routes. The SQL (forward only, the counts, row security) is proven live in
 * test/rls/community-dm-state-rls.spec.ts. Compiles at the base's types: the new methods are reached loosely.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { User } from '@prisma/client';
import { accessWorld } from './community/access/member-content-fixture';
import type { AccessWorld } from './community/access/member-content-fixture';
import { CommunityAccessService } from '../src/community/community-access.service';
import { CommunityDmsService } from '../src/community/dms/community-dms.service';
import { CommunityDmsRepository } from '../src/community/dms/community-dms.repository';
import { CommunityDmsController } from '../src/community/dms/community-dms.controller';
import { CommunityDmThreadSchema } from '../src/community/dto/community-dm.dto';
import { CommunityFeatureFlagGuard } from '../src/community/community-feature-flag.guard';
import { CommunityDmEnabledGuard } from '../src/community/community-write-flag.guard';
import { COMMUNITY_DISABLED_BODY } from '../src/community/dto/disabled-response.dto';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import type { PrismaService } from '../src/prisma.service';
import type { CommunityRealtimeService } from '../src/community/realtime/community-realtime.service';
import type { CommunityNotificationsService } from '../src/community/notifications/community-notifications.service';

function loose<T>(v: unknown): T {
  return v as T;
}

type Row = Record<string, any>;
const NOT_FOUND = { error: 'not_found', code: 'community.message.not_found' };
const READ_KEYS = ['last_read_at', 'last_read_message_id'];

interface World {
  w: AccessWorld;
  svc: CommunityDmsService;
  /** The repository's read-line reads and writes, stubbed: their SQL runs live in the rls spec. */
  repo: {
    readOf: jest.Mock;
    markRead: jest.Mock;
    unreadCounts: jest.Mock;
  };
  third: User;
}

async function world(): Promise<World> {
  const w = await accessWorld();
  const prisma = loose<PrismaService>(w.db);
  const realtime = {
    channels: {
      cohort: () => 'cohort',
      workspace: () => 'workspace',
      user: () => 'user',
      moderation: () => 'moderation',
    },
    cohortShard: () => 0,
    broadcastCommunityEvent: async () => undefined,
  };
  const push = { pushEnabled: () => false, sendCommunityPush: async () => undefined };
  const dms = new CommunityDmsRepository(prisma);
  const repo = {
    readOf: jest.fn(async () => null),
    markRead: jest.fn(async () => undefined),
    unreadCounts: jest.fn(
      async (_user: string, keys: string[]) => new Map(keys.map((k) => [k, 0])),
    ),
  };
  Object.assign(dms, repo);
  const svc = new CommunityDmsService(
    new CommunityAccessService(prisma),
    dms,
    loose<CommunityRealtimeService>(realtime),
    loose<CommunityNotificationsService>(push),
    w.safety,
  );
  return { w, svc, repo, third: w.member('Third Member') };
}

/** A service method by name, so this file compiles before the method exists (red, not a type error). */
function call(s: World, name: string): (...args: unknown[]) => Promise<Row> {
  const fn = loose<Record<string, unknown>>(s.svc)[name];
  if (typeof fn !== 'function') {
    return async () => {
      throw new Error(`CommunityDmsService.${name} does not exist yet`);
    };
  }
  return (...args) => (fn as (...a: unknown[]) => Promise<Row>).apply(s.svc, args);
}

const keyOf = (s: World, a: User, b: User) => CommunityDmsRepository.dmKey(s.w.wsId, a.id, b.id);

function seedDm(s: World, from: User, to: User, extra: Row = {}): Row {
  return s.w.db.seed('communityMessage', {
    workspace_id: s.w.wsId,
    scope: 'dm',
    kind: 'text',
    dm_key: keyOf(s, from, to),
    sender_id: from.id,
    recipient_user_id: to.id,
    body: 'Same time tomorrow?',
    visibility: 'active',
    parent_message_id: null,
    parent_message_at: null,
    removed_by_user_id: null,
    deleted_at: null,
    ...extra,
  });
}

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status?: number; getStatus?: () => number }) => e.getStatus?.() ?? e.status ?? 500,
  );
const body = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { getResponse?: () => unknown }) => e.getResponse?.() ?? null,
  );

describe('DM-PARITY-READ-BE: the read line of one DM, as space chat’s', () => {
  let s: World;
  beforeEach(async () => {
    s = await world();
  });

  it('GET answers the line in the space read shape; before any read, nulls', async () => {
    const { viewer, control } = s.w;
    const none = await call(s, 'getRead')(viewer, s.w.wsId, control.id);
    expect(Object.keys(none).sort()).toEqual(READ_KEYS);
    expect(none).toEqual({ last_read_at: null, last_read_message_id: null });
    expect(s.repo.readOf).toHaveBeenCalledWith(viewer.id, keyOf(s, viewer, control));

    const at = new Date('2027-01-02T03:04:05.678Z');
    const mid = randomUUID();
    s.repo.readOf.mockResolvedValueOnce({ last_read_at: at, last_read_message_id: mid });
    expect(await call(s, 'getRead')(viewer, s.w.wsId, control.id)).toEqual({
      last_read_at: at.toISOString(),
      last_read_message_id: mid,
    });
  });

  it('POST moves the line to a live message of this DM, either person’s, and answers the line as it stands', async () => {
    const { viewer, control } = s.w;
    const theirs = seedDm(s, control, viewer);
    const mine = seedDm(s, viewer, control);
    const at = new Date('2027-01-02T03:04:05.678Z');
    s.repo.readOf.mockResolvedValue({ last_read_at: at, last_read_message_id: theirs.id });

    const line = await call(s, 'markRead')(viewer, s.w.wsId, control.id, theirs.id);
    expect(s.repo.markRead).toHaveBeenCalledWith(viewer.id, keyOf(s, viewer, control), theirs.id);
    expect(line).toEqual({ last_read_at: at.toISOString(), last_read_message_id: theirs.id });

    await call(s, 'markRead')(viewer, s.w.wsId, control.id, mine.id); // their own message moves it too, as space
    expect(s.repo.markRead).toHaveBeenLastCalledWith(viewer.id, keyOf(s, viewer, control), mine.id);
    // The other person's line is theirs alone: their POST writes under their own id.
    await call(s, 'markRead')(control, s.w.wsId, viewer.id, mine.id);
    expect(s.repo.markRead).toHaveBeenLastCalledWith(
      control.id,
      keyOf(s, viewer, control),
      mine.id,
    );
  });

  it('POST with a message outside this DM, deleted, removed or unknown is the message 404 and writes nothing', async () => {
    const { viewer, control } = s.w;
    const otherDm = seedDm(s, s.third, control);
    const deleted = seedDm(s, control, viewer, { deleted_at: new Date(), visibility: 'hidden' });
    const removed = seedDm(s, control, viewer, {
      deleted_at: new Date(),
      removed_by_user_id: s.w.coach.id,
      body: null,
    });
    const space = s.w.db.seed('communityMessage', {
      workspace_id: s.w.wsId,
      cohort_id: s.w.cohortId,
      scope: 'cohort',
      kind: 'text',
      sender_id: control.id,
      body: 'Hello space',
      deleted_at: null,
    });
    for (const id of [otherDm.id, deleted.id, removed.id, space.id, randomUUID()]) {
      const got = await call(s, 'markRead')(viewer, s.w.wsId, control.id, id).then(
        () => 'answered',
        (e: { getStatus?: () => number; getResponse?: () => unknown; message?: string }) =>
          e.getStatus ? [e.getStatus(), e.getResponse?.()] : e.message,
      );
      expect([id, got]).toEqual([id, [404, NOT_FOUND]]);
    }
    expect(s.repo.markRead).not.toHaveBeenCalled();
  });

  it('a block either way refuses both routes with its 403 before the line is read or written', async () => {
    const { viewer, control } = s.w;
    const m = seedDm(s, control, viewer);
    await s.w.safety.block(viewer, control.id);
    expect(await status(call(s, 'getRead')(viewer, s.w.wsId, control.id))).toBe(403);
    expect(await status(call(s, 'markRead')(viewer, s.w.wsId, control.id, m.id))).toBe(403);
    expect(await status(call(s, 'getRead')(control, s.w.wsId, viewer.id))).toBe(403); // the other way
    expect(await status(call(s, 'markRead')(control, s.w.wsId, viewer.id, m.id))).toBe(403);
    expect(s.repo.readOf).not.toHaveBeenCalled();
    expect(s.repo.markRead).not.toHaveBeenCalled();
  });

  it('a pair the DM rule does not open (someone outside the community, an unknown community, oneself) is 404', async () => {
    const { viewer } = s.w;
    const outsider = loose<User>(
      s.w.db.seed('user', { role: 'student', name: 'Out Sider', deleted_at: null, coach_id: null }),
    );
    for (const [ws, other] of [
      [s.w.wsId, outsider.id],
      [randomUUID(), s.w.control.id],
      [s.w.wsId, viewer.id],
    ]) {
      expect(await status(call(s, 'getRead')(viewer, ws, other))).toBe(404);
      expect(await status(call(s, 'markRead')(viewer, ws, other, randomUUID()))).toBe(404);
    }
    expect(s.repo.readOf).not.toHaveBeenCalled();
    expect(s.repo.markRead).not.toHaveBeenCalled();
  });

  it('DMs off for the caller (their own off) is 403 community.dm.disabled on both routes', async () => {
    const { viewer, control } = s.w;
    const m = seedDm(s, control, viewer);
    const row = s.w.db.table('communityMembership').find((r) => r.user_id === viewer.id);
    if (!row) throw new Error('fixture: no membership');
    row.dm_enabled = false;
    expect(await body(call(s, 'getRead')(viewer, s.w.wsId, control.id))).toEqual({
      error: 'forbidden',
      code: 'community.dm.disabled',
    });
    expect(await status(call(s, 'markRead')(viewer, s.w.wsId, control.id, m.id))).toBe(403);
    expect(s.repo.markRead).not.toHaveBeenCalled();
  });
});

describe('DM-PARITY-READ-BE: unread_count on the DM list', () => {
  let s: World;
  beforeEach(async () => {
    s = await world();
  });

  it('each listed thread carries the caller’s unread_count for its key, asked once for the listed keys only', async () => {
    const { viewer, control } = s.w;
    seedDm(s, control, viewer);
    seedDm(s, viewer, s.third);
    const kc = keyOf(s, viewer, control);
    const kt = keyOf(s, viewer, s.third);
    s.repo.unreadCounts.mockResolvedValue(
      new Map([
        [kc, 3],
        [kt, 0],
      ]),
    );
    const { threads } = loose<{ threads: Row[] }>(await s.svc.listThreads(viewer, s.w.wsId, {}));
    expect(Object.fromEntries(threads.map((t) => [t.thread_id, t.unread_count]))).toEqual({
      [kc]: 3,
      [kt]: 0,
    });
    expect(s.repo.unreadCounts).toHaveBeenCalledTimes(1);
    expect(s.repo.unreadCounts.mock.calls[0][0]).toBe(viewer.id);
    expect([...s.repo.unreadCounts.mock.calls[0][1]].sort()).toEqual([kc, kt].sort());
  });

  it('a thread a block drops is not listed and its count is never asked', async () => {
    const { viewer, control } = s.w;
    seedDm(s, control, viewer);
    seedDm(s, viewer, s.third);
    await s.w.safety.block(s.third, viewer.id);
    const { threads } = loose<{ threads: Row[] }>(await s.svc.listThreads(viewer, s.w.wsId, {}));
    expect(threads.map((t) => t.thread_id)).toEqual([keyOf(s, viewer, control)]);
    expect(s.repo.unreadCounts.mock.calls[0][1]).toEqual([keyOf(s, viewer, control)]);
  });

  it('the thread shape takes an optional unread_count (a whole number, 0 or more); POST .../dms answers without it', async () => {
    const thread = {
      thread_id: 'k',
      workspace_id: randomUUID(),
      other_user_id: randomUUID(),
      other_display_name: null,
      created_at: null,
      last_message_at: null,
    };
    expect(CommunityDmThreadSchema.safeParse(thread).success).toBe(true);
    expect(CommunityDmThreadSchema.safeParse({ ...thread, unread_count: 4 }).success).toBe(true);
    expect(CommunityDmThreadSchema.safeParse({ ...thread, unread_count: -1 }).success).toBe(false);
    expect(CommunityDmThreadSchema.safeParse({ ...thread, unread_count: 1.5 }).success).toBe(false);
    const opened = await s.svc.openThread(s.w.viewer, s.w.wsId, s.w.control.id);
    expect(Object.keys(opened.thread)).not.toContain('unread_count');
    expect(s.repo.unreadCounts).not.toHaveBeenCalled();
  });
});

describe('DM-PARITY-READ-BE: the routes, and the dark path (FEATURE_COMMUNITY_DM unset answers 503)', () => {
  const FLAGS = ['FEATURE_COMMUNITY_API', 'FEATURE_COMMUNITY_DM'] as const;
  const saved: Record<string, string | undefined> = {};
  const user = { id: randomUUID(), role: 'student' };
  const ws = randomUUID();
  const rid = randomUUID();
  const mid = randomUUID();
  const LINE = { last_read_at: '2027-01-02T03:04:05.678Z', last_read_message_id: mid };
  let app: INestApplication;
  let stub: Record<string, jest.Mock>;

  beforeAll(async () => {
    for (const f of FLAGS) saved[f] = process.env[f];
    stub = {
      listThreads: jest.fn(async () => ({ threads: [] })),
      openThread: jest.fn(async () => ({ ok: 'open' })),
      listThread: jest.fn(async () => ({ messages: [] })),
      send: jest.fn(async () => ({ ok: 'sent' })),
      remove: jest.fn(async () => ({ ok: 'removed' })),
      getRead: jest.fn(async () => LINE),
      markRead: jest.fn(async () => LINE),
    };
    const mod = await Test.createTestingModule({
      controllers: [CommunityDmsController],
      providers: [
        { provide: CommunityDmsService, useValue: stub },
        CommunityFeatureFlagGuard,
        CommunityDmEnabledGuard,
        Reflector,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest().user = user;
          return true;
        },
      })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    for (const f of FLAGS) {
      if (saved[f] === undefined) delete process.env[f];
      else process.env[f] = saved[f];
    }
    await app?.close();
  });
  beforeEach(() => {
    for (const m of Object.values(stub)) m.mockClear();
    process.env.FEATURE_COMMUNITY_API = 'true';
    process.env.FEATURE_COMMUNITY_DM = 'true';
  });

  function hit(
    method: string,
    path: string,
    data?: unknown,
  ): Promise<{ status: number; body: any }> {
    const { port } = app.getHttpServer().address() as AddressInfo;
    const raw = data === undefined ? undefined : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: raw
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) }
            : {},
        },
        (res) => {
          let got = '';
          res.on('data', (c) => (got += c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: got ? JSON.parse(got) : null }),
          );
        },
      );
      req.on('error', reject);
      if (raw) req.write(raw);
      req.end();
    });
  }

  const read = `/community/workspaces/${ws}/dms/${rid}/read`;

  it('DMs off (FEATURE_COMMUNITY_DM unset): GET and POST .../read answer 503 COMMUNITY_DISABLED_BODY and reach nothing', async () => {
    delete process.env.FEATURE_COMMUNITY_DM;
    expect(await hit('GET', read)).toEqual({ status: 503, body: COMMUNITY_DISABLED_BODY });
    expect(await hit('POST', read, { message_id: mid })).toEqual({
      status: 503,
      body: COMMUNITY_DISABLED_BODY,
    });
    for (const m of Object.values(stub)) expect(m).not.toHaveBeenCalled();
  });

  it('DMs on: GET .../read reaches getRead(user, workspace, recipient) and answers the line', async () => {
    expect(await hit('GET', read)).toEqual({ status: 200, body: LINE });
    expect(stub.getRead.mock.calls).toEqual([[expect.objectContaining({ id: user.id }), ws, rid]]);
  });

  it('DMs on: POST .../read reaches markRead(user, workspace, recipient, message) and answers 200 (as the space POST)', async () => {
    expect(await hit('POST', read, { message_id: mid })).toEqual({ status: 200, body: LINE });
    expect(stub.markRead.mock.calls).toEqual([
      [expect.objectContaining({ id: user.id }), ws, rid, mid],
    ]);
  });

  it('DMs on: POST .../read with no message_id, a non-uuid one or another key is 400 before anything is read', async () => {
    for (const bad of [{}, { message_id: 'not-a-message' }, { message_id: mid, extra: 1 }]) {
      expect((await hit('POST', read, bad)).status).toBe(400);
    }
    expect(stub.markRead).not.toHaveBeenCalled();
  });

  it('both read routes carry the guards, in order, and the roles of every DM route', () => {
    const dm = loose<Record<string, object | undefined>>(CommunityDmsController.prototype);
    const meta = (key: string, handler: object | undefined): unknown =>
      handler ? Reflect.getMetadata(key, handler) : undefined;
    for (const name of ['getRead', 'markRead']) {
      expect([name, meta('__guards__', dm[name])]).toEqual([
        name,
        [JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard],
      ]);
      expect([name, meta(ROLES_KEY, dm[name])]).toEqual([name, meta(ROLES_KEY, dm.listThreads)]);
    }
  });
});
