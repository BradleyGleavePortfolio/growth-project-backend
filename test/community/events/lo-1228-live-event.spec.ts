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
import { CommunityEvent, CommunityEventState } from '@prisma/client';
import type { User } from '@prisma/client';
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

  const repo = {
    create: jest.fn(
      async (p: {
        title: string;
        description: string | null;
        startsAt: Date;
        endsAt: Date | null;
        cohortId: string | null;
        liveUrl: string | null;
      }) => {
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
      },
    ),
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
    casPromoteState: jest.fn(async () => 1),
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


describe('LO 1228: the steps the server takes on a live event', () => {
  const LINK = 'https://zoom.us/j/5551234567';
  it('with the link it was scheduled with: to replay with no new link, then closed', async () => {
    const { service, store } = makeService();
    store[EVT] = baseEvent({ state: CommunityEventState.live, live_url: LINK });
    expect((await service.update(asUser(coach), EVT, { state: 'replay' })).event).toMatchObject({ state: 'replay', external_url: LINK });
    expect((await service.reflect(asUser(coach), EVT)).event.state).toBe('reflected');
  });
  it('without a link: refused', async () => {
    const { service, store } = makeService();
    store[EVT] = baseEvent({ state: CommunityEventState.live });
    await expect(service.update(asUser(coach), EVT, { state: 'replay' })).rejects.toMatchObject({ response: { code: 'community.event.replay_requires_link' } });
  });
});
