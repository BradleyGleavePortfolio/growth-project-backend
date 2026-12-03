/**
 * COACH-SPACE-SETTINGS-BE (agent alm; 203-D62, #203-E124): the server pieces Space settings (S2_k03_rename),
 * Posting (S2_k05_posting) and the welcome card (S2_d1_first) need. No DB here: the real services and repository
 * run over mocks; the live proof on the replayed migration chain (the column defaults, the backfill on sample rows,
 * the row-layer reply refusal, the reads on real rows) is test/rls/community-space-settings-rls.spec.ts.
 *  1. both spaces made at setup are stored default spaces (is_default_space), and is_default is unchanged;
 *  2. a Replies in threads switch per space (replies_enabled) that the text, photo and voice sends honour and the
 *     cohort PATCH saves;
 *  3. PATCH /community/workspaces/:id saves "Members can message each other" (dm_enabled_default), coach only;
 *  4. GET /community/me carries first_run: true for the coach while his community's open spaces are exactly the two
 *     default spaces and he has written nothing in it.
 */
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import type { CommunityCohort, CommunityMessage, CommunityWorkspace, User } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import type { ClassConstructor } from 'class-transformer';
import { validate } from 'class-validator';
import { CommunityRepository, DEFAULT_SPACES } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';
import type { CohortWithPackages } from '../../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { UpdateCohortDto } from '../../../src/community/cohorts/community-cohort.dto';
import {
  CommunityCohortListResponseSchema,
  CommunityCohortResponseSchema,
} from '../../../src/community/dto/community-cohort.dto';
import { CommunityMeResponseSchema } from '../../../src/community/dto/community-me.dto';
import * as workspaceDto from '../../../src/community/dto/community-workspace.dto';
import type { CommunityWorkspaceResponse } from '../../../src/community/dto/community-workspace.dto';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import { CommunityVoiceService } from '../../../src/community/voice/community-voice.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import { stub } from '../../utils/trial-fakes';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const SPACE = '33333333-3333-4333-8333-333333333333';
const PARENT = '44444444-4444-4444-8444-444444444444';
const COACH = '0c0ac000-0000-4000-8000-00000000000a';
const CLIENT = '0c11e000-0000-4000-8000-000000000001';
const coach = stub<User>({ id: COACH, role: 'coach', coach_id: null });
const otherCoach = stub<User>({
  id: '0c0ac000-0000-4000-8000-00000000000b',
  role: 'coach',
  coach_id: null,
});
const client = stub<User>({ id: CLIENT, role: 'student', coach_id: COACH });
const platformOwner = stub<User>({
  id: '00000000-0000-4000-8000-0000000000ff',
  role: 'owner',
  coach_id: null,
});
const REPLIES_OFF = { error: 'forbidden', code: 'community.space.replies_off' };

// The surface this PR adds, reached through typed views so the tests-first commit compiles before it exists (the
// pre-commit hook type-checks the whole project); at the PR head each view is the real member.
type SettingsService = {
  updateWorkspaceSettings(
    user: User,
    workspaceId: string,
    body: { dm_enabled_default: boolean },
  ): Promise<CommunityWorkspaceResponse>;
};
const settingsOf = (s: CommunityService) => stub<SettingsService>(s);
const firstRunOf = (r: CommunityRepository) =>
  stub<{ coachFirstRun(workspaceId: string, coachId: string): Promise<boolean> }>(r);
// first_run is on the answer (true) only during the coach's first run; otherwise the key is absent.
const firstRun = (me: unknown) => {
  const fields = stub<Record<string, unknown>>(me);
  return 'first_run' in fields ? fields.first_run : 'absent';
};
const UpdateWorkspaceSettingsDto =
  stub<Record<string, ClassConstructor<object>>>(workspaceDto).UpdateWorkspaceSettingsDto;

async function answer(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    return { status: 200, body: await p };
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
}

function workspace(over: Partial<CommunityWorkspace> = {}): CommunityWorkspace {
  const at = new Date('2026-11-01T00:00:00.000Z');
  return stub<CommunityWorkspace>({
    id: WS,
    coach_id: COACH,
    name: 'Community',
    slug: `coach-${COACH}`,
    description: null,
    dm_enabled_default: true,
    hall_enabled: true,
    events_enabled: false,
    challenges_enabled: false,
    max_cohort_members: null,
    created_at: at,
    updated_at: at,
    archived_at: null,
    ...over,
  });
}

describe('COACH-SPACE-SETTINGS-BE 1: the two setup spaces are stored default spaces', () => {
  it('ensureWorkspaceForCoach writes Announcements and Everyone with is_default_space true', async () => {
    const createMany = jest.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    const prisma = {
      communityWorkspace: {
        findFirst: jest.fn(async () => null),
        upsert: jest.fn(async () => workspace()),
      },
      communityCohort: { createMany },
    };
    await new CommunityRepository(stub(prisma)).ensureWorkspaceForCoach(COACH);
    const rows = (createMany.mock.calls[0][0] as { data: Array<Record<string, unknown>> }).data;
    expect(rows.map((r) => r.name)).toEqual(DEFAULT_SPACES.map((s) => s.name));
    expect(rows.map((r) => r.is_default_space)).toEqual([true, true]);
  });

  it('the space reads carry is_default_space and replies_enabled beside the unchanged is_default', () => {
    const row = {
      id: SPACE,
      workspace_id: WS,
      name: 'Everyone',
      is_default: false,
      kind: 'chat',
      posting_policy: 'all',
      visibility: 'clients',
      description: null,
      member_count: 0,
      my_role: 'coach',
    };
    expect(
      CommunityCohortListResponseSchema.safeParse({ feature_flag_state: 'enabled', cohorts: [row] })
        .success,
    ).toBe(false);
    const listed = CommunityCohortListResponseSchema.parse({
      feature_flag_state: 'enabled',
      cohorts: [{ ...row, is_default_space: true, replies_enabled: false }],
    });
    expect(listed.cohorts[0]).toMatchObject({
      is_default: false,
      is_default_space: true,
      replies_enabled: false,
    });
    const one = {
      feature_flag_state: 'enabled',
      id: SPACE,
      workspace_id: WS,
      name: 'Everyone',
      is_default: false,
      kind: 'chat',
      posting_policy: 'all',
      visibility: 'clients',
      description: null,
      package_ids: [],
      member_count: 0,
      created_at: new Date().toISOString(),
      my_membership: null,
    };
    expect(CommunityCohortResponseSchema.safeParse(one).success).toBe(false);
    expect(
      CommunityCohortResponseSchema.parse({
        ...one,
        is_default_space: true,
        replies_enabled: true,
      }),
    ).toMatchObject({
      is_default_space: true,
      replies_enabled: true,
    });
  });
});

describe('COACH-SPACE-SETTINGS-BE 2: Replies in threads, per space', () => {
  function chatHarness(repliesEnabled: boolean) {
    const rows: CommunityMessage[] = [];
    const parent = stub<CommunityMessage>({
      id: PARENT,
      workspace_id: WS,
      cohort_id: SPACE,
      scope: 'cohort',
      kind: 'text',
      sender_id: COACH,
      body: 'Week one',
      created_at: new Date('2026-11-20T10:00:00.000Z'),
      updated_at: new Date('2026-11-20T10:00:00.000Z'),
      deleted_at: null,
      plan_context_type: null,
      parent_message_id: null,
      high_alert: false,
    });
    rows.push(parent);
    const communityMessage = {
      create: jest.fn(async ({ data }: { data: Partial<CommunityMessage> }) => {
        const at = new Date();
        const row = stub<CommunityMessage>({
          created_at: at,
          updated_at: at,
          deleted_at: null,
          plan_context_type: null,
          high_alert: false,
          ...data,
          id: data.id ?? randomUUID(),
        });
        rows.push(row);
        return row;
      }),
      findFirst: jest.fn(
        async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      ),
      updateMany: jest.fn(async () => ({ count: 0 })),
    };
    const prisma: Record<string, unknown> = {
      communityMessage,
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => []),
    };
    prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
    const space = stub<CommunityCohort>({
      id: SPACE,
      workspace_id: WS,
      kind: 'chat',
      posting_policy: 'all',
      replies_enabled: repliesEnabled,
    });
    const access = {
      findCohort: jest.fn(async () => space),
      canAccessCohort: jest.fn(async () => true),
      assertCanPost: jest.fn(async () => undefined),
      isWorkspaceCoach: jest.fn(async (_ws: string, id: string) => id === COACH),
    };
    type Deps = ConstructorParameters<typeof CommunityMessagesService>;
    const service = new CommunityMessagesService(
      stub<Deps[0]>(access),
      new CommunityMessagesRepository(stub(prisma)),
      stub<Deps[2]>({ broadcastCommunityEvent: async () => undefined }),
      stub<Deps[3]>({}),
      safetyWithBlocks(),
      stub<Deps[5]>({ pushEnabled: () => false }),
    );
    return { rows, service };
  }

  it.each<[string, User, boolean, string | undefined, number]>([
    ['a client reply in a space with replies on is sent', client, true, PARENT, 200],
    ['a client reply in a space with replies off is refused', client, false, PARENT, 403],
    [
      'the coach reply in a space with replies off is refused too (the space has no threads)',
      coach,
      false,
      PARENT,
      403,
    ],
    ['a top-level message in a space with replies off is sent', client, false, undefined, 200],
  ])('%s', async (_case, who, on, parentId, status) => {
    const h = chatHarness(on);
    const before = h.rows.length;
    const res = await answer(h.service.send(who, SPACE, 'Done for today', undefined, parentId));
    expect(res.status).toBe(status);
    if (status === 403) expect(res.body).toEqual(REPLIES_OFF);
    expect(h.rows.length).toBe(before + (status === 200 ? 1 : 0));
  });

  it('a photo reply in a space with replies off is refused before its upload is checked', async () => {
    const h = chatHarness(false);
    const res = await answer(
      h.service.send(client, SPACE, '', undefined, PARENT, { key: 'k', width: 1, height: 1 }),
    );
    expect(res).toEqual({ status: 403, body: REPLIES_OFF });
    expect(h.rows).toHaveLength(1);
  });

  it("a voice reply in a space with replies off is refused the same way, the coach's too; with replies on it goes past", async () => {
    const voiceFor = (on: boolean) => {
      const access = {
        findWorkspace: jest.fn(async () => ({ id: WS })),
        findCohort: jest.fn(async () => ({
          id: SPACE,
          workspace_id: WS,
          kind: 'chat',
          posting_policy: 'all',
          replies_enabled: on,
        })),
        canAccessCohort: jest.fn(async () => true),
        assertCanPost: jest.fn(async () => undefined),
        isWorkspaceCoach: jest.fn(async (_ws: string, id: string) => id === COACH),
      };
      const repo = {
        findChatMessage: jest.fn(async () => ({
          id: PARENT,
          created_at: new Date(),
          scope: 'cohort',
          workspace_id: WS,
          cohort_id: SPACE,
          sender_id: COACH,
          deleted_at: null,
          plan_context_type: null,
          parent_message_id: null,
        })),
        createVoiceNote: jest.fn(),
      };
      type Deps = ConstructorParameters<typeof CommunityVoiceService>;
      const voice = new CommunityVoiceService(
        stub<Deps[0]>(access),
        stub<Deps[1]>(repo),
        stub<Deps[2]>({ bucket: () => 'voice-notes' }),
        stub<Deps[3]>({}),
        stub<Deps[4]>({ capture: jest.fn() }),
        safetyWithBlocks(),
      );
      return { voice, repo };
    };
    const reply = {
      storage_key: 'not-minted.m4a',
      cohort_id: SPACE,
      duration_ms: 5000,
      bytes: 120000,
      mime_type: 'audio/mp4' as const,
      parent_message_id: PARENT,
    };
    for (const who of [client, coach]) {
      const off = voiceFor(false);
      expect(await answer(off.voice.create(who, WS, reply))).toEqual({
        status: 403,
        body: REPLIES_OFF,
      });
      expect(off.repo.createVoiceNote).not.toHaveBeenCalled();
      // Replies on: the reply passes this check and meets the next one (the unminted upload key, 400).
      expect((await answer(voiceFor(true).voice.create(who, WS, reply))).status).toBe(400);
    }
  });

  it('PATCH /community/cohorts/:id takes replies_enabled (a boolean only) and the admin view returns both flags', async () => {
    const dto = (body: object) =>
      validate(plainToInstance(UpdateCohortDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
    expect(await dto({ replies_enabled: false })).toHaveLength(0);
    expect((await dto({ replies_enabled: 'no' })).map((e) => e.property)).toEqual([
      'replies_enabled',
    ]);

    const at = new Date('2026-11-01T00:00:00.000Z');
    const stored = stub<CohortWithPackages>({
      id: SPACE,
      workspace_id: WS,
      name: 'Everyone',
      description: null,
      status: 'active',
      starts_at: null,
      ends_at: null,
      capacity: null,
      sort_order: 1,
      kind: 'chat',
      posting_policy: 'all',
      visibility: 'clients',
      packages: [],
      created_at: at,
      updated_at: at,
      archived_at: null,
      is_default_space: true,
      replies_enabled: true,
    });
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...stored,
      ...data,
    }));
    const prisma = {
      communityCohort: {
        findUnique: jest.fn(async () => stored),
        update,
        findFirst: jest.fn(async () => null),
      },
    };
    const access = {
      isWorkspaceCoach: jest.fn(async (_ws: string, id: string) => id === COACH),
      canAccessCohort: jest.fn(async () => false),
    };
    type Deps = ConstructorParameters<typeof CommunityCohortWriteService>;
    const writes = new CommunityCohortWriteService(
      stub<Deps[0]>(access),
      new CommunityCohortWriteRepository(stub(prisma)),
    );
    const res = await writes.update(
      coach,
      SPACE,
      plainToInstance(UpdateCohortDto, { replies_enabled: false }),
    );
    expect(update.mock.calls[0][0].data).toEqual({ replies_enabled: false });
    expect(res.cohort).toMatchObject({ is_default_space: true, replies_enabled: false });
    // Leaving it out changes nothing.
    await writes.update(coach, SPACE, plainToInstance(UpdateCohortDto, { name: 'Everyone else' }));
    expect(update.mock.calls[1][0].data).not.toHaveProperty('replies_enabled');
    // Another coach cannot (the same 404 as a space that does not exist).
    expect(
      (
        await answer(
          writes.update(
            otherCoach,
            SPACE,
            plainToInstance(UpdateCohortDto, { replies_enabled: false }),
          ),
        )
      ).status,
    ).toBe(404);
  });
});

describe('COACH-SPACE-SETTINGS-BE 3: PATCH /community/workspaces/:id, "Members can message each other"', () => {
  function harness(ws: CommunityWorkspace | null) {
    const update = jest.fn(async ({ data }: { data: Partial<CommunityWorkspace> }) => ({
      ...(ws as CommunityWorkspace),
      ...data,
    }));
    const prisma = { communityWorkspace: { findUnique: jest.fn(async () => ws), update } };
    const service = new CommunityService(
      stub(prisma),
      new CommunityRepository(stub(prisma)),
      safetyWithBlocks(),
    );
    return { service, update };
  }

  it('the body is exactly { dm_enabled_default: boolean }', async () => {
    const dto = (body: object) =>
      validate(plainToInstance(UpdateWorkspaceSettingsDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
    expect(await dto({ dm_enabled_default: false })).toHaveLength(0);
    expect(await dto({})).not.toHaveLength(0);
    expect(await dto({ dm_enabled_default: 'false' })).not.toHaveLength(0);
    expect(await dto({ dm_enabled_default: true, name: 'x' })).not.toHaveLength(0);
  });

  it('the community coach turns it off and on; the answer is the GET view', async () => {
    const h = harness(workspace());
    const off = await settingsOf(h.service).updateWorkspaceSettings(coach, WS, {
      dm_enabled_default: false,
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: WS },
      data: { dm_enabled_default: false },
    });
    expect(off).toMatchObject({
      id: WS,
      dm_enabled_default: false,
      access: 'owner',
      owner_coach_user_id: COACH,
    });
    expect(
      (await settingsOf(h.service).updateWorkspaceSettings(coach, WS, { dm_enabled_default: true }))
        .dm_enabled_default,
    ).toBe(true);
  });

  it.each<[string, User, CommunityWorkspace | null, number, unknown]>([
    [
      'another coach is refused',
      otherCoach,
      workspace(),
      403,
      { error: 'forbidden', code: 'community.workspace.not_coach' },
    ],
    [
      'a client of the community is refused',
      client,
      workspace(),
      403,
      { error: 'forbidden', code: 'community.workspace.not_coach' },
    ],
    [
      'an unknown community is 404',
      coach,
      null,
      404,
      { error: 'not_found', code: 'community.workspace.not_found' },
    ],
    [
      'an archived community is refused',
      coach,
      workspace({ archived_at: new Date() }),
      409,
      { error: 'conflict', code: 'community.workspace.archived' },
    ],
  ])('%s, and nothing is written', async (_case, who, ws, status, body) => {
    const h = harness(ws);
    expect(
      await answer(
        settingsOf(h.service).updateWorkspaceSettings(who, OTHER_WS, { dm_enabled_default: false }),
      ),
    ).toEqual({ status, body });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('the platform owner may change it (the cohort writes rule)', async () => {
    const h = harness(workspace());
    expect(
      (
        await settingsOf(h.service).updateWorkspaceSettings(platformOwner, WS, {
          dm_enabled_default: false,
        })
      ).dm_enabled_default,
    ).toBe(false);
  });
});

describe('COACH-SPACE-SETTINGS-BE 4: first_run on GET /community/me', () => {
  type Space = { workspace_id: string; archived_at: Date | null; is_default_space: boolean };
  function world(
    spaces: Space[],
    messages: Array<{ workspace_id: string; sender_id: string; scope: string }> = [],
    posts: Array<{ workspace_id: string; author_id: string }> = [],
  ) {
    const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
      Object.entries(where).every(([k, v]) => row[k] === v);
    return {
      communityCohort: {
        findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          spaces.filter((s) => matches(s, where)),
        ),
      },
      communityMessage: {
        findFirst: jest.fn(
          async ({ where }: { where: Record<string, unknown> }) =>
            messages.find((m) => matches(m, where)) ?? null,
        ),
      },
      communityPost: {
        findFirst: jest.fn(
          async ({ where }: { where: Record<string, unknown> }) =>
            posts.find((p) => matches(p, where)) ?? null,
        ),
      },
    };
  }
  const def = (over: Partial<Space> = {}): Space => ({
    workspace_id: WS,
    archived_at: null,
    is_default_space: true,
    ...over,
  });

  it.each<
    [
      string,
      Space[],
      Array<{ workspace_id: string; sender_id: string; scope: string }>,
      Array<{ workspace_id: string; author_id: string }>,
      boolean,
    ]
  >([
    ['only the two default spaces and nothing written: first run', [def(), def()], [], [], true],
    [
      'a space of his own as well: not first run',
      [def(), def(), def({ is_default_space: false })],
      [],
      [],
      false,
    ],
    [
      'a space of his own he deleted does not count',
      [def(), def(), def({ is_default_space: false, archived_at: new Date() })],
      [],
      [],
      true,
    ],
    [
      'one default space only (a community made before C6-B1): not first run',
      [def()],
      [],
      [],
      false,
    ],
    [
      'a default space deleted: not first run',
      [def(), def({ archived_at: new Date() })],
      [],
      [],
      false,
    ],
    [
      'a message of his in a space: not first run',
      [def(), def()],
      [{ workspace_id: WS, sender_id: COACH, scope: 'cohort' }],
      [],
      false,
    ],
    [
      'a post of his: not first run',
      [def(), def()],
      [],
      [{ workspace_id: WS, author_id: COACH }],
      false,
    ],
    [
      'a client message, a DM of his, or his message in another community: still first run',
      [def(), def()],
      [
        { workspace_id: WS, sender_id: CLIENT, scope: 'cohort' },
        { workspace_id: WS, sender_id: COACH, scope: 'dm' },
        { workspace_id: OTHER_WS, sender_id: COACH, scope: 'cohort' },
      ],
      [{ workspace_id: OTHER_WS, author_id: COACH }],
      true,
    ],
  ])('%s', async (_case, spaces, messages, posts, expected) => {
    expect(
      await firstRunOf(new CommunityRepository(stub(world(spaces, messages, posts)))).coachFirstRun(
        WS,
        COACH,
      ),
    ).toBe(expected);
  });

  function meHarness(on: boolean) {
    const repo = {
      findActiveMembershipForUser: jest.fn(async () => null),
      ensureWorkspaceForCoach: jest.fn(async () => workspace()),
      findDefaultCohortForCoach: jest.fn(async () => null),
      findCohortsForUser: jest.fn(async () => []),
      coachFirstRun: jest.fn(async () => on),
    };
    // With the member-DM switch on, a client's /me also asks which communities she could keep a thread with a coach
    // she left in (formerCoachDms): none here, a client who never moved.
    const service = new CommunityService(
      stub({ communityMembership: { findMany: jest.fn(async () => []) } }),
      stub<CommunityRepository>(repo),
      safetyWithBlocks(),
    );
    return { repo, service };
  }
  const env = { ...process.env };
  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_API = 'true';
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it('the coach reads first_run from his own community', async () => {
    for (const on of [true, false]) {
      const h = meHarness(on);
      const me = await h.service.getMe(coach);
      expect(firstRun(CommunityMeResponseSchema.parse(me))).toBe(on ? true : 'absent');
      expect(h.repo.coachFirstRun).toHaveBeenCalledWith(WS, COACH);
    }
  });

  it('a client and the platform owner get no first_run, and the coach query never runs', async () => {
    // Both states of the member-DM switch (the "All switches on" job turns it on).
    for (const dm of ['false', 'true']) {
      process.env.FEATURE_COMMUNITY_DM = dm;
      for (const who of [stub<User>({ ...client, coach_id: null }), platformOwner]) {
        const h = meHarness(true);
        expect(firstRun(await h.service.getMe(who))).toBe('absent');
        expect(h.repo.coachFirstRun).not.toHaveBeenCalled();
      }
    }
  });

  it('with Community switched off there is no first_run', async () => {
    process.env.FEATURE_COMMUNITY_API = 'false';
    const h = meHarness(true);
    expect(firstRun(await h.service.getMe(coach))).toBe('absent');
    expect(h.repo.coachFirstRun).not.toHaveBeenCalled();
  });
});
