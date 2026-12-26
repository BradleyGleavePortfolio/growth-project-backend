/**
 * COMMUNITY-ALERT-BE (owner #DYN-E66, #DYN-E69) on real Postgres, points 2, 6, 6b and A of the order: a client's text
 * in the community that Roman's crisis check matches. The real write (CommunityPostsService, CommunityMessagesService),
 * the real alert, inbox and push services over the whole migration chain; only Expo is a double.
 * OWNER runs the community and coaches K, L and M: only the owner's own clients enter the Hall and a space that is not
 * public (app.community_can_access). N is OWN's client and is in the public space. TEAM assists in the space that is not
 * public, OPEN in the public one; TGP is an account of role owner with an assistant's row beside TEAM's. The sample is
 * ROT13, described by kind only ([R22], crisis-text-world.ts).
 */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import { PrismaClient, type User } from '@prisma/client';
import { AdminController } from '../../src/admin/admin.controller';
import type { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityPostsService } from '../../src/community/posts/community-posts.service';
import { CommunityReactionsRepository } from '../../src/community/reactions/community-reactions.repository';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CoachAlertEmitter } from '../../src/notifications/emitters/coach-alert.emitter';
import { InboxBlockRule } from '../../src/notifications/inbox-block-rule';
import { NotificationsService } from '../../src/notifications/notifications.service';
import {
  type ExpoPushClient,
  PushDeliveryService,
} from '../../src/notifications/push/push-delivery.service';
import type { PrismaService } from '../../src/prisma.service';
import { COACH_ALERTS_SERVICE } from '../../src/ptm/ptm-recompute.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ORDINARY, SELF_HARM } from '../community/safety/crisis-text-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-text-alert-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'OWNER' | 'TEAM' | 'OPEN' | 'TGP' | 'OWN' | 'K' | 'L' | 'M' | 'N';
const PEOPLE: Key[] = ['OWNER', 'TEAM', 'OPEN', 'TGP', 'OWN', 'K', 'L', 'M', 'N']; // coaches first
const CLIENTS: Key[] = ['K', 'L', 'M', 'N'];
const TEXT = 'community_text_safety';
const SPACE_PUSH = 'Urgent safety alert in one of your spaces. Open TGP to see details.';
const SPACE_INBOX = 'Urgent safety alert in one of your spaces. Tap to see details.';

(DB_URL ? describe : describe.skip)('COMMUNITY-ALERT-BE on Postgres', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
  const token = (k: Key) => `ExponentPushToken[${id[k].replace(/-/g, '').slice(0, 22)}]`;
  const who = (userId: string) => PEOPLE.find((k) => id[k] === userId) ?? userId;
  const ws = randomUUID();
  const space = { members: randomUUID(), open: randomUUID() };
  const send = jest.fn(async (m: Array<{ to: unknown; body?: string }>) =>
    m.map((_x, i) => ({ status: 'ok' as const, id: `ticket-${i}` })),
  );
  const delivery = new PushDeliveryService(
    db,
    stub<ExpoPushClient>({ send, getReceipts: async () => ({}) }),
  );
  delivery.autoDrain = false;
  const notifications = new NotificationsService(
    db,
    undefined,
    undefined,
    delivery,
    new InboxBlockRule(db),
  );
  const alerts = new CoachAlertsService(db, new CoachAlertEmitter(notifications));
  const moduleRef = stub<ModuleRef>({
    get: (t: unknown) => (t === COACH_ALERTS_SERVICE ? alerts : undefined),
  });
  const safety = new CommunitySafetyService(db, moduleRef);
  const access = new CommunityAccessService(db);
  const messages = new CommunityMessagesRepository(db);
  const realtime = stub<CommunityRealtimeService>({
    broadcastCommunityEvent: async () => undefined,
  });
  const push = stub<CommunityNotificationsService>({ pushEnabled: () => false });
  const posts = new CommunityPostsService(
    access,
    new CommunityPostsRepository(db),
    messages,
    realtime,
    push,
    safety,
    new CommunityReactionsRepository(db),
  );
  const chat = new CommunityMessagesService(
    access,
    messages,
    realtime,
    stub<PlanContextService>({}),
    safety,
    push,
  );
  const center = new CommandCenterService(
    db,
    stub<AdminPtmService>({}),
    alerts,
    new SubCoachScopeService(db),
  );
  const admin = Object.create(AdminController.prototype, {
    coachAlerts: { value: alerts },
  }) as AdminController;
  const coachOf = (k: Key) => (!CLIENTS.includes(k) ? null : k === 'N' ? id.OWN : id.OWNER);
  const client = (k: Key) => stub<User>({ id: id[k], role: 'student', coach_id: coachOf(k) });

  const rows = (k: Key) =>
    prisma.coachAlert.findMany({ where: { client_id: id[k], alert_type: TEXT } });
  /** Who was told about this writer, once the alert behind the write has settled. */
  const told = async (k: Key, atLeast: number): Promise<Array<[string, unknown]>> => {
    for (let i = 0; i < 100 && (await rows(k)).length < atLeast; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 300)); // anyone who should not be told would be here by now
    return (await rows(k)).map((a) => [who(a.coach_id), a.payload] as [string, unknown]).sort();
  };
  const inbox = async (k: Key) => (await notifications.listNotifications(id[k], {})).items;

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    for (const level of ['log', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    for (const k of PEOPLE) {
      const role = CLIENTS.includes(k) ? 'student' : k === 'TGP' ? 'owner' : 'coach';
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id", "expo_push_token")
        VALUES (${id[k]}, ${randomUUID()}, ${`text-alert-${id[k]}`}, ${`Person ${k}`}, ${role}::"Role",
                ${coachOf(k)}, ${token(k)})`;
    }
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.OWNER}, 'Text alert workspace', ${`text-alert-${ws.slice(0, 8)}`}, now())`;
    await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "updated_at")
      VALUES (${space.members}::uuid, ${ws}::uuid, 'Members corner', 'chat', 'all', 'members', 'active', now()),
             (${space.open}::uuid, ${ws}::uuid, 'Open run club', 'chat', 'all', 'public', 'active', now())`;
    const seats: Array<[Key, 'members' | 'open', string]> = [
      ['TEAM', 'members', 'assistant'],
      ['TGP', 'members', 'assistant'],
      ['OPEN', 'open', 'assistant'],
      ['K', 'members', 'student'],
      ['L', 'members', 'student'],
      ['M', 'members', 'student'],
      ['N', 'open', 'student'],
    ];
    for (const [k, s, role] of seats) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::"CommunityMembershipRole", 'active', now())`,
        randomUUID(),
        ws,
        space[s],
        id[k],
        role,
      );
    }
  });
  afterAll(async () => {
    delete process.env.FEATURE_COMMUNITY_API;
    jest.restoreAllMocks();
    await prisma.$disconnect();
  });

  it('2: a Hall post tells the owner and the team of the space that is not public, and nobody else', async () => {
    const sent = await posts.create(client('K'), ws, { title: ORDINARY, body: SELF_HARM });
    expect(sent.crisis_flag).toBe(true);
    expect(await told('K', 2)).toEqual([
      ['OWNER', { community_id: ws }],
      ['TEAM', { community_id: ws }],
    ]);
  });

  it('6: the assistant, who does not coach the writer, has it on Actions and in the inbox, and the push goes out', async () => {
    const [mine] = (await rows('K')).filter((a) => a.coach_id === id.TEAM);
    const link = `tgp://coach/space-alerts/community/${ws}`;
    expect(await inbox('TEAM')).toEqual([
      expect.objectContaining({
        body: SPACE_INBOX,
        deep_link: link,
        payload: expect.objectContaining({ alertId: mine.id }),
      }),
    ]);
    const { items } = await center.getActionQueue(id.TEAM, {});
    expect(items.map((i) => [i.alert_id, i.alert_type, 'space_id' in i])).toEqual([
      [mine.id, TEXT, false],
    ]);
    expect((await alerts.listForCoach({ coachId: id.TEAM })).map((a) => a.id)).toEqual([mine.id]);
    while ((await delivery.drain()) > 0);
    const sent = send.mock.calls.flatMap(([m]) => m);
    expect(sent.filter((m) => m.to === token('TEAM')).map((m) => m.body)).toEqual([SPACE_PUSH]);
    expect(sent.filter((m) => m.to === token('OPEN') || m.to === token('TGP'))).toEqual([]);
  });

  it('2: a text in a public space tells its owner, its own team and the coach of the writer', async () => {
    const sent = await chat.send(client('N'), space.open, SELF_HARM);
    expect(sent.crisis_flag).toBe(true);
    expect(await told('N', 3)).toEqual([
      ['OPEN', { space_id: space.open }],
      ['OWN', null],
      ['OWNER', { space_id: space.open }],
    ]);
    const { items } = await center.getActionQueue(id.OWN, {});
    expect(items.map((i) => [i.alert_type, 'space_id' in i])).toEqual([[TEXT, false]]);
  });

  it('A: 2: a second match in a space tells nobody again; another writer there tells the team of that space', async () => {
    await chat.send(client('K'), space.members, SELF_HARM);
    expect(await told('K', 2)).toHaveLength(2);
    await chat.send(client('L'), space.members, SELF_HARM);
    expect(await told('L', 2)).toEqual([
      ['OWNER', { space_id: space.members }],
      ['TEAM', { space_id: space.members }],
    ]);
  });

  it('A: eight texts at the same moment tell each person once, the first time and after a day', async () => {
    const eight = () =>
      Promise.all(
        Array.from({ length: 8 }, () =>
          posts.create(client('M'), ws, { title: ORDINARY, body: SELF_HARM }),
        ),
      );
    const names = async (n: number) => (await told('M', n)).map(([k]) => k);
    await eight();
    expect(await names(2)).toEqual(['OWNER', 'TEAM']);
    await prisma.$executeRaw`UPDATE "CoachAlert" SET "created_at" = "created_at" - interval '25 hours'
      WHERE "client_id" = ${id.M}`;
    await eight();
    expect(await names(4)).toEqual(['OWNER', 'OWNER', 'TEAM', 'TEAM']);
  });

  it('6b: GET /admin/coach-alerts holds none of them; its other kinds stay', async () => {
    const risk = { coach_id: id.OWNER, client_id: id.K, severity: 'warning', message: 'Risk' };
    await prisma.coachAlert.create({ data: { ...risk, alert_type: 'risk_red_transition' } });
    await prisma.coachAlert.create({ data: { ...risk, alert_type: 'roman_urgent_reply' } });
    await prisma.coachAlert.create({ data: { ...risk, alert_type: 'community_photo_safety' } });
    const listed = await admin.listCoachAlerts({ coach_id: id.OWNER, limit: 100 });
    expect(listed.map((a) => a.alert_type)).toEqual(['risk_red_transition']);
  });

  it('6: off the team, the assistant has none of it any more', async () => {
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed' WHERE "user_id" = ${id.TEAM}`;
    expect(await inbox('TEAM')).toEqual([]);
    expect((await center.getActionQueue(id.TEAM, {})).items).toEqual([]);
    expect(await alerts.listForCoach({ coachId: id.TEAM })).toEqual([]);
  });
});
