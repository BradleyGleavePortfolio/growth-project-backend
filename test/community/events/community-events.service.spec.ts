/**
 * community-events.service.spec.ts — v2-3 service behaviour with mocked deps.
 *
 * DB-free: the repository, access service, realtime, and push are mocked. This
 * exercises the brief's named cases that do NOT require a live Postgres:
 *   - coach-only write authorization (client create/transition → 403)
 *   - RSVP permissions (client may set going/maybe/declined; not attended/missed)
 *   - replay attach moves to `replay` and validates the external link
 *   - reflected transition + reflected_at stamp
 *   - illegal transitions rejected (backward / skip)
 *   - cross-tenant non-leak (non-member read → 404)
 *   - tomorrow + live transition jobs
 */

import 'reflect-metadata';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CommunityEvent, CommunityEventState } from '@prisma/client';
import type { User } from '@prisma/client';
import { CommunityEventsController } from '../../../src/community/events/community-events.controller';
import { CommunityEventsService } from '../../../src/community/events/community-events.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import { InMemoryPrisma } from '../safety/in-memory-prisma';

type AnyUser = { id: string; role: string };

const coach: AnyUser = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'coach',
};
const client: AnyUser = {
  id: '22222222-2222-4222-8222-222222222222',
  role: 'student',
};
const stranger: AnyUser = {
  id: '33333333-3333-4333-8333-333333333333',
  role: 'student',
};

function asUser(u: AnyUser): User {
  return u as User;
}

const WS = '44444444-4444-4444-8444-444444444444';
const EVT = '55555555-5555-4555-8555-555555555555';
const EVT_NEW = '66666666-6666-4666-8666-666666666666';

function baseEvent(over: Partial<CommunityEvent> = {}): CommunityEvent {
  const now = new Date('2026-07-01T12:00:00.000Z');
  return {
    id: EVT,
    workspace_id: WS,
    cohort_id: null,
    created_by_id: coach.id,
    title: 'Form Check Friday',
    description: null,
    state: CommunityEventState.scheduled,
    starts_at: new Date('2026-07-02T17:00:00.000Z'),
    ends_at: null,
    live_url: null,
    replay_media_asset_id: null,
    reflected_at: null,
    created_at: now,
    updated_at: now,
    canceled_at: null,
    ...over,
  };
}

function makeService(blocks: Array<[string, string]> = [], world?: InMemoryPrisma) {
  const store: Record<string, CommunityEvent> = {
    [EVT]: baseEvent(),
  };

  const access = {
    findWorkspace: jest.fn(async (id: string) =>
      id === WS ? { id: WS, coach_id: coach.id } : null,
    ),
    findCohort: jest.fn(async () => null),
    canAccessWorkspace: jest.fn(async (_id: string, u: AnyUser) =>
      u.id === stranger.id ? false : true,
    ),
    canAccessCohort: jest.fn(async () => true),
    isWorkspaceCoach: jest.fn(async (_id: string, userId: string) => userId === coach.id),
    listAccessibleCohortIds: jest.fn(async (): Promise<string[]> => []),
    readersOf: jest.fn(async (_ws: string, _c: string | null, people: string[]) => people),
    // Membership-role resolvers used by RSVP eligibility (F1). By default a
    // non-coach caller resolves to an active STUDENT membership so the happy
    // path RSVPs; tests override these to model an assistant / co_coach row.
    membershipInWorkspace: jest.fn(async (_id: string, userId: string) =>
      userId === coach.id ? null : { role: 'student', status: 'active', user_id: userId },
    ),
    membershipInCohort: jest.fn(async (_id: string, userId: string) =>
      userId === coach.id ? null : { role: 'student', status: 'active', user_id: userId },
    ),
  };

  type NewEvent = {
    title: string;
    description: string | null;
    startsAt: Date;
    endsAt: Date | null;
    cohortId: string | null;
    liveUrl: string | null;
  };
  const create = jest.fn(async (p: NewEvent) => {
    const e = baseEvent({
      id: EVT_NEW,
      title: p.title,
      description: p.description ?? null,
      starts_at: p.startsAt,
      ends_at: p.endsAt ?? null,
      cohort_id: p.cohortId ?? null,
      live_url: p.liveUrl ?? null,
    });
    store[EVT_NEW] = e;
    return e;
  });
  const repo = {
    create,
    // As the repository's: the row under this id if there is one, else a new one with it (keyedWrite).
    createKeyed: jest.fn(async (id: string, p: NewEvent) => {
      const replayed = id in store;
      if (!replayed) store[id] = { ...(await create(p)), id };
      return { row: store[id], replayed };
    }),
    findById: jest.fn(async (id: string) => store[id] ?? null),
    list: jest.fn(async () => [] as CommunityEvent[]),
    update: jest.fn(async (id: string, data: Record<string, unknown>) => {
      store[id] = { ...store[id], ...data, updated_at: new Date() } as ReturnType<typeof baseEvent>;
      return store[id];
    }),
    upsertRsvp: jest.fn(async (p: Record<string, unknown>) => ({
      event_id: p.eventId,
      user_id: p.userId,
      status: p.status,
      created_at: new Date(),
      updated_at: new Date(),
    })),
    findRsvp: jest.fn(async () => null),
    rsvpCounts: jest.fn(async () => ({
      going: 0,
      maybe: 0,
      declined: 0,
      attended: 0,
      missed: 0,
    })),
    // F3: CAS promotion + atomic reminder claim. casPromoteState returns the
    // count actually flipped (1 = this worker won); claimReminderRecipients
    // returns ONLY the rows this call claimed (atomic stamp).
    // It changes the stored row, and only from the state it was asked for.
    casPromoteState: jest.fn(
      async (p: { eventId: string; fromState: string; toState: CommunityEventState }) => {
        const e = store[p.eventId];
        if (e && e.state !== p.fromState) return 0;
        const reflected_at = p.toState === 'reflected' ? new Date() : null;
        if (e) store[p.eventId] = { ...e, state: p.toState, reflected_at };
        return 1;
      },
    ),
    claimReminderRecipients: jest.fn(
      async (): Promise<Array<{ id: string; user_id: string }>> => [],
    ),
    findScheduledStartingBefore: jest.fn(async (): Promise<CommunityEvent[]> => []),
    findDueForLive: jest.fn(async () => []),
  };

  const realtime = {
    channels: { event: (id: string) => `community:event:${id}` },
    broadcastCommunityEvent: jest.fn(async () => undefined),
  };
  const push = { sendCommunityPush: jest.fn(async () => undefined) };

  const service = new CommunityEventsService(
    access as never,
    repo as never,
    realtime as never,
    push as never,
    safetyWithBlocks(blocks, world),
  );
  return { service, access, repo, realtime, push, store };
}

// The refusal as src/community/events/community-events.service.ts sends it.
const ILLEGAL = { code: 'community.event.illegal_transition', reason: 'illegal_edge' };

describe('CommunityEventsService (v2-3)', () => {
  describe('create', () => {
    it('lets the owning coach create an event', async () => {
      const { service } = makeService();
      const res = await service.create(coach as never, WS, {
        title: 'Live Q&A',
        starts_at: '2026-07-05T17:00:00.000Z',
      });
      expect(res.event.state).toBe('scheduled');
      expect(res.event.title).toBe('Live Q&A');
    });

    it('rejects a client create with 403', async () => {
      const { service } = makeService();
      await expect(
        service.create(client as never, WS, {
          title: 'x',
          starts_at: '2026-07-05T17:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('hides the workspace from a non-member (404, no leak)', async () => {
      const { service } = makeService();
      await expect(
        service.create(stranger as never, WS, {
          title: 'x',
          starts_at: '2026-07-05T17:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects ends_at before starts_at', async () => {
      const { service } = makeService();
      await expect(
        service.create(coach as never, WS, {
          title: 'x',
          starts_at: '2026-07-05T17:00:00.000Z',
          ends_at: '2026-07-05T16:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects an off-allowlist live link', async () => {
      const { service } = makeService();
      await expect(
        service.create(coach as never, WS, {
          title: 'x',
          starts_at: '2026-07-05T17:00:00.000Z',
          live_url: 'http://evil.example.com',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('read non-leak', () => {
    it('returns 404 for a stranger reading an event', async () => {
      const { service, access } = makeService();
      access.canAccessWorkspace.mockResolvedValue(false);
      await expect(service.getOne(stranger as never, EVT)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('returns 404 for a missing event', async () => {
      const { service } = makeService();
      await expect(service.getOne(coach as never, 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('transitions', () => {
    it('coach may advance scheduled → live', async () => {
      const { service } = makeService();
      const res = await service.update(coach as never, EVT, {
        state: 'live',
      });
      expect(res.event.state).toBe('live');
    });

    it('rejects a backward transition', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.live;
      await expect(
        service.update(coach as never, EVT, { state: 'scheduled' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(['live', 'replay'] as const)('a PATCH may close an event from %s', async (state) => {
      const { service, store } = makeService();
      store[EVT].state = state;
      const { event } = await service.update(coach as never, EVT, { state: 'reflected' });
      expect(event).toMatchObject({ state: 'reflected', reflected_at: expect.any(String) });
    });

    it.each(['scheduled', 'tomorrow'] as const)(
      'rejects skipping %s → reflected',
      async (state) => {
        const { service, store, repo } = makeService();
        store[EVT].state = state;
        await expect(
          service.update(coach as never, EVT, { state: 'reflected' }),
        ).rejects.toMatchObject({ status: 400, response: ILLEGAL });
        expect(repo.update).not.toHaveBeenCalled();
      },
    );

    it('rejects a client transition with 403', async () => {
      const { service } = makeService();
      await expect(service.update(client as never, EVT, { state: 'live' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('replay attach', () => {
    it('attaches an external replay link and moves to replay', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.live;
      const res = await service.attachReplay(coach as never, EVT, 'https://vimeo.com/12345');
      expect(res.event.state).toBe('replay');
      expect(res.event.external_url).toContain('vimeo.com');
    });

    it('rejects an invalid replay link', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.live;
      await expect(
        service.attachReplay(coach as never, EVT, 'javascript:alert(1)'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a client replay attach with 403', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.live;
      await expect(
        service.attachReplay(client as never, EVT, 'https://vimeo.com/1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('reflect', () => {
    it('marks a replay event reflected and stamps reflected_at', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.replay;
      const res = await service.reflect(coach as never, EVT);
      expect(res.event.state).toBe('reflected');
      expect(res.event.reflected_at).not.toBeNull();
    });

    it('closes a live event that has no recording', async () => {
      const { service, store, realtime } = makeService();
      store[EVT].state = CommunityEventState.live;
      const res = await service.reflect(coach as never, EVT);
      expect(res.event).toMatchObject({ state: 'reflected', reflected_at: expect.any(String) });
      expect(realtime.broadcastCommunityEvent).toHaveBeenCalledTimes(1);
      // Tapped again after a lost answer: the same answer, no second change, no second broadcast.
      expect(await service.reflect(coach as never, EVT)).toEqual(res);
      expect(realtime.broadcastCommunityEvent).toHaveBeenCalledTimes(1);
    });

    it.each(['scheduled', 'tomorrow'] as const)(
      'rejects reflect from a state that has not begun (%s)',
      async (state) => {
        const { service, store, realtime } = makeService();
        store[EVT].state = state;
        await expect(service.reflect(coach as never, EVT)).rejects.toMatchObject({
          status: 400,
          response: ILLEGAL,
        });
        expect(store[EVT].state).toBe(state);
        expect(realtime.broadcastCommunityEvent).not.toHaveBeenCalled();
      },
    );
  });

  describe('rsvp permissions', () => {
    it('lets a client RSVP going', async () => {
      const { service } = makeService();
      const res = await service.rsvp(client as never, EVT, 'going');
      expect(res.rsvp.status).toBe('going');
    });

    it('rejects a client self-asserting attended', async () => {
      const { service } = makeService();
      await expect(service.rsvp(client as never, EVT, 'attended')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects RSVP on a reflected (historical) event', async () => {
      const { service, store } = makeService();
      store[EVT].state = CommunityEventState.reflected;
      await expect(service.rsvp(client as never, EVT, 'going')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('hides the event from a stranger RSVP (404)', async () => {
      const { service, access } = makeService();
      access.canAccessWorkspace.mockResolvedValue(false);
      await expect(service.rsvp(stranger as never, EVT, 'going')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('list cohort scoping (F1 — cross-cohort leak)', () => {
    const COHORT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    it('bounds a plain member to workspace-wide + their own cohorts', async () => {
      const { service, access, repo } = makeService();
      // The caller is an active member of cohort A only.
      access.listAccessibleCohortIds.mockResolvedValue([COHORT_A]);
      await service.list(client as never, WS, {});
      // Not a coach/owner → list is scoped to the caller's accessible cohorts.
      expect(access.isWorkspaceCoach).toHaveBeenCalledWith(WS, client.id);
      expect(access.listAccessibleCohortIds).toHaveBeenCalledWith(WS, client.id);
      expect(repo.list).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WS,
          cohortScope: { accessibleCohortIds: [COHORT_A] },
        }),
      );
    });

    it('a member of no cohort sees only workspace-wide events', async () => {
      const { service, access, repo } = makeService();
      access.listAccessibleCohortIds.mockResolvedValue([]);
      await service.list(client as never, WS, {});
      expect(repo.list).toHaveBeenCalledWith(
        expect.objectContaining({
          cohortScope: { accessibleCohortIds: [] },
        }),
      );
    });

    it('a workspace coach sees every cohort (unscoped)', async () => {
      const { service, access, repo } = makeService();
      await service.list(coach as never, WS, {});
      expect(repo.list).toHaveBeenCalledWith(expect.objectContaining({ cohortScope: null }));
      expect(access.listAccessibleCohortIds).not.toHaveBeenCalled();
    });
  });

  describe('list pages', () => {
    const at = new Date('2026-07-02T17:00:00.000Z');
    const row = (n: number) =>
      baseEvent({ id: `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`, starts_at: at });

    it('hands out the date and the id of the last row, and takes them back', async () => {
      const { service, repo } = makeService();
      repo.list.mockResolvedValue([row(3), row(2), row(1)]);
      const page = await service.list(coach as never, WS, { limit: '2' });
      expect(page.events.map((e) => e.id)).toEqual([row(3).id, row(2).id]);
      expect(page.next_before).toBe(`2026-07-02T17:00:00.000Z_${row(2).id}`);
      const query = { limit: '2', before: page.next_before as string };
      repo.list.mockResolvedValue([row(1)]);
      expect((await service.list(coach as never, WS, query)).next_before).toBeNull();
      expect(repo.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ before: { startsAt: at, id: row(2).id } }),
      );
    });

    it.each(['', 'yesterday', '1', '2026-13-40', `${at.toISOString()}_7`])(
      'refuses a before that cannot be read (%j), never reads it as none',
      async (before) => {
        const { service, repo } = makeService();
        const query = { limit: '30', before };
        await expect(service.list(coach as never, WS, query)).rejects.toMatchObject({
          status: 400,
          response: { code: 'community.event.invalid_before' },
        });
        expect(repo.list).not.toHaveBeenCalled();
      },
    );
  });

  describe('one Idempotency-Key, one event', () => {
    const KEY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const draft = { title: 'Members night', starts_at: '2026-07-05T17:00:00.000Z' };
    /** POST .../events as the route takes it: login, community, body, Idempotency-Key header. */
    const sender = () => {
      const made = makeService();
      const routes = new CommunityEventsController(made.service);
      const send = (key?: string, body: object = draft, who: AnyUser = coach) =>
        Reflect.apply(routes.create, routes, [{ user: who }, WS, body, key]);
      return { ...made, send };
    };

    it('twice: the first event again, one row, one "created"', async () => {
      const { send, repo, realtime } = sender();
      const first = await send(KEY);
      expect(await send(KEY)).toEqual(first);
      expect(repo.create).toHaveBeenCalledTimes(1);
      expect(realtime.broadcastCommunityEvent).toHaveBeenCalledTimes(1);
    });

    it('with another body: 409, as posts', async () => {
      const { send, repo } = sender();
      await send(KEY);
      await expect(send(KEY, { ...draft, title: 'Members day' })).rejects.toMatchObject({
        status: 409,
        response: { code: 'community.message.idempotency_key_reused' },
      });
      expect(repo.create).toHaveBeenCalledTimes(1);
    });

    it('not a UUID: 400, as posts', async () => {
      const { send, repo } = sender();
      await expect(send('tap-2')).rejects.toMatchObject({
        status: 400,
        response: { code: 'community.message.idempotency_key_invalid' },
      });
      expect(repo.create).not.toHaveBeenCalled();
    });

    it("none, or another person's: an event each time", async () => {
      const { send, repo } = sender();
      const owner = { id: '99999999-9999-4999-8999-999999999999', role: 'owner' };
      const made = [await send(KEY), await send(), await send(), await send(KEY, draft, owner)];
      expect(repo.create).toHaveBeenCalledTimes(4);
      expect(made[3].event.id).not.toBe(made[0].event.id);
    });
  });

  // ALL-ON-FIX-BE (owner rule 1, C6-WINS-MOVE): the author rule posts use. Coach-made events are kept; a row
  // whose author is a client who moved to another coach drops out of the list and reads as not found.
  describe('a client who left (rule 1)', () => {
    const LEFT = '77777777-7777-4777-8777-777777777777';
    const EVT_LEFT = '88888888-8888-4888-8888-888888888888';
    function world(): InMemoryPrisma {
      const w = new InMemoryPrisma();
      w.seed('communityWorkspace', { id: WS, coach_id: coach.id });
      w.seed('user', { id: coach.id, role: 'coach', coach_id: null });
      w.seed('user', { id: client.id, role: 'student', coach_id: coach.id });
      w.seed('user', {
        id: LEFT,
        role: 'student',
        coach_id: '99999999-9999-4999-8999-999999999999',
      });
      return w;
    }

    it('lists the coach event and leaves out the one by the client who left', async () => {
      const { service, repo, store } = makeService([], world());
      store[EVT_LEFT] = baseEvent({ id: EVT_LEFT, created_by_id: LEFT });
      repo.list.mockResolvedValue([store[EVT], store[EVT_LEFT]]);
      const ids = async (u: AnyUser) =>
        (await service.list(u as never, WS, {})).events.map((e) => e.id);
      expect(await ids(coach)).toEqual([EVT]);
      expect(await ids(client)).toEqual([EVT]);
    });

    it('reads the coach event by id; the one by the client who left is not found', async () => {
      const { service, store } = makeService([], world());
      store[EVT_LEFT] = baseEvent({ id: EVT_LEFT, created_by_id: LEFT });
      await expect(service.getOne(asUser(client), EVT)).resolves.toBeDefined();
      await expect(service.getOne(asUser(coach), EVT_LEFT)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('broadcast semantics (F4)', () => {
    it('emits community.event.created on create (not state_changed)', async () => {
      const { service, realtime } = makeService();
      await service.create(coach as never, WS, {
        title: 'Live Q&A',
        starts_at: '2026-07-05T17:00:00.000Z',
      });
      const names = realtime.broadcastCommunityEvent.mock.calls.map((c: unknown[]) => c[1]);
      expect(names).toContain('community.event.created');
      expect(names).not.toContain('community.event.state_changed');
    });

    it('emits community.event.rsvp_changed on RSVP (not state_changed)', async () => {
      const { service, realtime } = makeService();
      await service.rsvp(client as never, EVT, 'going');
      const names = realtime.broadcastCommunityEvent.mock.calls.map((c: unknown[]) => c[1]);
      expect(names).toContain('community.event.rsvp_changed');
      expect(names).not.toContain('community.event.state_changed');
    });

    it('emits state_changed only on a real transition', async () => {
      const { service, realtime } = makeService();
      await service.update(coach as never, EVT, { state: 'live' });
      const names = realtime.broadcastCommunityEvent.mock.calls.map((c: unknown[]) => c[1]);
      expect(names).toContain('community.event.state_changed');
    });
  });

  describe('rsvp eligibility + closure (F5)', () => {
    it('rejects a coach RSVP with a typed 403', async () => {
      const { service } = makeService();
      // coach is the owning workspace coach → isWorkspaceCoach true.
      await expect(service.rsvp(coach as never, EVT, 'going')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('rejects an owner RSVP with a typed 403', async () => {
      const { service } = makeService();
      const owner = { id: 'owner-1', role: 'owner' };
      await expect(service.rsvp(owner as never, EVT, 'going')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('rejects RSVP after ends_at has passed (rsvp_closed)', async () => {
      const { service, store } = makeService();
      store[EVT].ends_at = new Date('2020-01-01T00:00:00.000Z'); // in the past
      await expect(service.rsvp(client as never, EVT, 'going')).rejects.toMatchObject({
        response: { code: 'community.event.rsvp_closed' },
      });
    });

    it('member happy path: client RSVPs going before ends_at', async () => {
      const { service, store } = makeService();
      // ends_at far in the future → still open.
      store[EVT].ends_at = new Date('2030-01-01T00:00:00.000Z');
      const res = await service.rsvp(client as never, EVT, 'going');
      expect(res.rsvp.status).toBe('going');
    });

    it('rejects an active co_coach (assistant) member on a workspace-wide event', async () => {
      const { service, access } = makeService();
      // Global role student but the workspace membership is an assistant
      // (API co_coach) row — must NOT be allowed to pollute attendee counts.
      access.membershipInWorkspace.mockResolvedValue({
        role: 'assistant',
        status: 'active',
        user_id: client.id,
      } as never);
      await expect(service.rsvp(client as never, EVT, 'going')).rejects.toMatchObject({
        response: { code: 'community.event.rsvp_not_eligible' },
      });
    });

    it('C6-BVIS: a client the space lets in with no row RSVPs; outside the rule they cannot', async () => {
      const { service, access, store } = makeService();
      store[EVT].cohort_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      access.membershipInCohort.mockResolvedValue(null);
      expect((await service.rsvp(client as never, EVT, 'going')).rsvp.status).toBe('going');
      access.canAccessCohort.mockResolvedValue(false); // outside the rule the event itself is not found
      await expect(service.rsvp(client as never, EVT, 'going')).rejects.toMatchObject({
        response: { code: 'community.event.not_found' },
      });
    });

    it('rejects an active co_coach (assistant) member on a cohort-scoped event', async () => {
      const COHORT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const { service, access, store } = makeService();
      store[EVT].cohort_id = COHORT;
      access.membershipInCohort.mockResolvedValue({
        role: 'assistant',
        status: 'active',
        user_id: client.id,
      } as never);
      await expect(service.rsvp(client as never, EVT, 'going')).rejects.toMatchObject({
        response: { code: 'community.event.rsvp_not_eligible' },
      });
      // Eligibility resolved the COHORT membership, not the workspace one.
      expect(access.membershipInCohort).toHaveBeenCalledWith(COHORT, client.id);
    });

    it('allows an active student member on a cohort-scoped event (happy path)', async () => {
      const COHORT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const { service, store } = makeService();
      store[EVT].cohort_id = COHORT;
      // Default cohort membership mock returns an active student row.
      const res = await service.rsvp(client as never, EVT, 'going');
      expect(res.rsvp.status).toBe('going');
    });
  });

  describe('transition jobs', () => {
    it('promotes a scheduled event in-window to tomorrow and reminds RSVPs', async () => {
      const { service, repo, push } = makeService();
      const soon = baseEvent({
        id: 'evt-soon',
        starts_at: new Date('2026-07-01T20:00:00.000Z'),
      });
      repo.findScheduledStartingBefore.mockResolvedValue([soon] as never);
      repo.claimReminderRecipients.mockResolvedValue([{ id: 'r1', user_id: client.id }] as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const promoted = await service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100);
      expect(promoted).toBe(1);
      expect(repo.casPromoteState).toHaveBeenCalledWith({
        eventId: 'evt-soon',
        fromState: CommunityEventState.scheduled,
        toState: CommunityEventState.tomorrow,
      });
      expect(repo.claimReminderRecipients).toHaveBeenCalledTimes(1);
      expect(push.sendCommunityPush).toHaveBeenCalledTimes(1);
    });

    it('reminds only the RSVPs who may still read the event (C6-BVIS: a client who moved is skipped)', async () => {
      const { service, access, repo, push } = makeService();
      repo.findScheduledStartingBefore.mockResolvedValue([
        baseEvent({ starts_at: new Date('2026-07-01T20:00:00.000Z') }),
      ]);
      repo.claimReminderRecipients.mockResolvedValue([
        { id: 'r1', user_id: client.id },
        { id: 'r2', user_id: stranger.id },
      ]);
      access.readersOf.mockResolvedValue([client.id]);
      await service.runTomorrowPromotion(
        new Date('2026-07-01T12:00:00.000Z'),
        24 * 60 * 60 * 1000,
        100,
      );
      expect(access.readersOf).toHaveBeenCalledWith(WS, null, [client.id, stranger.id]);
      expect(push.sendCommunityPush.mock.calls).toEqual([
        [expect.objectContaining({ recipientId: client.id })],
      ]);
    });

    it('CAS loser (count===0) promotes nothing and emits no ping/push', async () => {
      const { service, repo, realtime, push } = makeService();
      const soon = baseEvent({
        id: 'evt-soon',
        starts_at: new Date('2026-07-01T20:00:00.000Z'),
      });
      repo.findScheduledStartingBefore.mockResolvedValue([soon] as never);
      // Another replica already flipped the row → this worker loses the CAS.
      repo.casPromoteState.mockResolvedValue(0 as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const promoted = await service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100);
      expect(promoted).toBe(0);
      expect(repo.claimReminderRecipients).not.toHaveBeenCalled();
      expect(realtime.broadcastCommunityEvent).not.toHaveBeenCalled();
      expect(push.sendCommunityPush).not.toHaveBeenCalled();
    });

    it('parallel double-invoke: one transition, one broadcast, one push per RSVP', async () => {
      const { service, repo, realtime, push } = makeService();
      const soon = baseEvent({
        id: 'evt-soon',
        starts_at: new Date('2026-07-01T20:00:00.000Z'),
      });
      repo.findScheduledStartingBefore.mockResolvedValue([soon] as never);
      // Exactly ONE of the two concurrent CAS calls flips the row.
      let casCalls = 0;
      repo.casPromoteState.mockImplementation(async () => (casCalls++ === 0 ? 1 : 0));
      // The reminder claim is atomic: only the winning worker's claim returns
      // the recipient; a second claim sees it already stamped → empty.
      let claimCalls = 0;
      repo.claimReminderRecipients.mockImplementation((async () =>
        claimCalls++ === 0 ? [{ id: 'r1', user_id: client.id }] : []) as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const [a, b] = await Promise.all([
        service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100),
        service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100),
      ]);
      expect(a + b).toBe(1); // exactly one transition across both invocations
      const stateChanged = realtime.broadcastCommunityEvent.mock.calls.filter(
        (c: unknown[]) => c[1] === 'community.event.state_changed',
      );
      expect(stateChanged).toHaveLength(1);
      expect(push.sendCommunityPush).toHaveBeenCalledTimes(1);
    });

    it('does not label an already-started event tomorrow', async () => {
      const { service, repo } = makeService();
      const past = baseEvent({
        id: 'evt-past',
        starts_at: new Date('2026-07-01T11:00:00.000Z'),
      });
      repo.findScheduledStartingBefore.mockResolvedValue([past] as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const promoted = await service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100);
      expect(promoted).toBe(0);
    });

    it('promotes a started event to live', async () => {
      const { service, repo } = makeService();
      const due = baseEvent({
        id: 'evt-due',
        state: CommunityEventState.tomorrow,
        starts_at: new Date('2026-07-01T11:00:00.000Z'),
      });
      repo.findDueForLive.mockResolvedValue([due] as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const promoted = await service.runLivePromotion(now, 100);
      expect(promoted).toBe(1);
      expect(repo.casPromoteState).toHaveBeenCalledWith({
        eventId: 'evt-due',
        fromState: CommunityEventState.tomorrow,
        toState: CommunityEventState.live,
      });
    });

    it('live promotion CAS loser promotes nothing and emits no ping', async () => {
      const { service, repo, realtime } = makeService();
      const due = baseEvent({
        id: 'evt-due',
        state: CommunityEventState.tomorrow,
        starts_at: new Date('2026-07-01T11:00:00.000Z'),
      });
      repo.findDueForLive.mockResolvedValue([due] as never);
      repo.casPromoteState.mockResolvedValue(0 as never);
      const now = new Date('2026-07-01T12:00:00.000Z');
      const promoted = await service.runLivePromotion(now, 100);
      expect(promoted).toBe(0);
      expect(realtime.broadcastCommunityEvent).not.toHaveBeenCalled();
    });
  });

  // ── Two-way block (owner-approved copy: they can no longer see your posts) ──

  describe('two-way block on coach-created events', () => {
    // The service takes a Prisma User; the fixture carries the two fields read.
    const clientUser = asUser(client);
    const pairs: Array<[string, [string, string]]> = [
      ['the coach blocked the client', [coach.id, client.id]],
      ['the client blocked the coach (coach messaging block)', [client.id, coach.id]],
    ];

    it.each(pairs)(
      'when %s: hidden from the list, 404 by id and on RSVP; unblock restores',
      async (_l, pair) => {
        const blocks: Array<[string, string]> = [pair];
        const { service, repo } = makeService(blocks);
        repo.list.mockResolvedValue([baseEvent()]);
        expect((await service.list(clientUser, WS, {})).events).toEqual([]);
        await expect(service.getOne(clientUser, EVT)).rejects.toBeInstanceOf(NotFoundException);
        await expect(service.rsvp(clientUser, EVT, 'going')).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(repo.upsertRsvp).not.toHaveBeenCalled();
        blocks.length = 0;
        expect((await service.list(clientUser, WS, {})).events).toHaveLength(1);
        await expect(service.getOne(clientUser, EVT)).resolves.toBeDefined();
      },
    );

    it('never sends an "event starting soon" push across a block', async () => {
      const blocked = '77777777-7777-4777-8777-777777777777';
      const { service, repo, push } = makeService([[coach.id, blocked]]);
      const soon = baseEvent({
        id: 'evt-soon',
        starts_at: new Date('2026-07-01T20:00:00.000Z'),
      });
      // casPromoteState defaults to 1 (this worker wins the transition).
      repo.findScheduledStartingBefore.mockResolvedValue([soon]);
      repo.claimReminderRecipients.mockResolvedValue([
        { id: 'r1', user_id: client.id },
        { id: 'r2', user_id: blocked },
      ]);
      const now = new Date('2026-07-01T12:00:00.000Z');
      await service.runTomorrowPromotion(now, 24 * 60 * 60 * 1000, 100);
      await new Promise((r) => setImmediate(r));
      expect(push.sendCommunityPush).toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: client.id }),
      );
      expect(push.sendCommunityPush).not.toHaveBeenCalledWith(
        expect.objectContaining({ recipientId: blocked }),
      );
    });
  });
});
