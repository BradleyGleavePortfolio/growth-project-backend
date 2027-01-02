// test/roman-safety-coach-alerts.spec.ts
//
// B-R1F, now for the community's two safety alerts, the only ones left
// (ROMAN-QUIET-BE: nobody is told of a safety reply of Roman). The stored row
// and every push name no one and carry no message; the alert card (action
// queue) is built for the client's current coach only and quotes nothing. The
// push breaks quiet hours (owner 57q), and a push or inbox tap reads that one
// alert by id (owner 57d). No network, no DB.

import { NotFoundException } from '@nestjs/common';
import { CoachAlertsService, onceAlertId } from '../src/coach/coach-alerts.service';
import { CoachAlertsController } from '../src/coach/coach-alerts.controller';
import { NotificationsController } from '../src/notifications/notifications.controller';
import { CommandCenterService } from '../src/coach/command-center/command-center.service';
import { CommandCenterController } from '../src/coach/command-center/command-center.controller';
import type { ChurnInterventionService } from '../src/coach/command-center/churn-intervention.service';
import { CoachAlertEmitter } from '../src/notifications/emitters/coach-alert.emitter';
import { NotificationKind } from '../src/notifications/notification-kind';
import {
  COACH_SAFETY_ALERT_SCREEN,
  SAFETY_ALERT_PUSH_BODY,
  lockScreenCopy,
} from '../src/notifications/push/lock-screen-copy';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import type { PrismaService } from '../src/prisma.service';
import type { NotificationsService } from '../src/notifications/notifications.service';
import type { AdminPtmService } from '../src/admin/ptm/admin-ptm.service';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import type { AuthedRequest } from '../src/auth/auth-request';
import type { ExpoPushMessage } from 'expo-server-sdk';
import { NotificationsService as RealNotificationsService } from '../src/notifications/notifications.service';
import { PushDeliveryService } from '../src/notifications/push/push-delivery.service';
import { PICKED_21_TO_8 } from './utils/picked-hours';
import { pushOutboxWorld } from './utils/push-outbox-fake';
import { whereMatches } from './utils/notification-where';

const URGENT_PUSH = 'Urgent safety alert for one of your clients. Open TGP to see details.';
// Owner 57d: the coach's inbox row for the same alerts.
const URGENT_INBOX = 'Urgent safety alert for one of your clients. Tap to see details.';
// The approved in-app titles, first name only.
const PHOTO_LINE =
  'Our safety check stopped a space chat photo from Jane. Please check in with them today.';
const TEXT_LINE =
  'Something Jane wrote in the community set off the safety check. Please check in with them today.';

describe('the lock-screen push', () => {
  it('is the fixed line for each safety alert, under the coach-alert title, and never the alert text', () => {
    const now = new Date('2026-10-12T12:00:00Z');
    const plain = lockScreenCopy(NotificationKind.COACH_ALERT, 'Jane Doe', {}, now);
    for (const safetyAlert of ['community_photo_safety', 'community_text_safety']) {
      expect(
        lockScreenCopy(NotificationKind.COACH_ALERT, 'Jane Doe', { safetyAlert }, now),
      ).toEqual({ title: plain.title, body: URGENT_PUSH });
    }
    expect(
      lockScreenCopy(NotificationKind.COACH_ALERT, 'x', { safetyAlert: 'toString' }, now),
    ).toEqual(plain);
    expect(SAFETY_ALERT_PUSH_BODY).toEqual({
      // FR-1152 (#172-5): the space chat photo safety alert, the same line.
      community_photo_safety: URGENT_PUSH,
      // COMMUNITY-ALERT-BE (#DYN-E66): a client's community text, the same line.
      community_text_safety: URGENT_PUSH,
      // FLAG-PUSH-BE: a client flagged in their consultation; the general line, so no reason shows.
      client_flagged: plain.body,
    });
  });
});

describe('the emitter', () => {
  function emitter() {
    const create = jest.fn(async (_input: Record<string, unknown>) => ({ id: 'n1' }));
    const sendPush = jest.fn(async (_input: Record<string, unknown>) => ({ sent: 1, failed: 0 }));
    return {
      e: new CoachAlertEmitter(
        fakeOf<NotificationsService>({ createNotification: create, sendPush }),
      ),
      create,
      sendPush,
    };
  }
  const base = {
    coachId: 'coach-1',
    alertId: 'a1',
    severity: 'critical',
    clientUserId: 'client-1',
  };

  it.each(['community_photo_safety', 'community_text_safety'])(
    '%s: the inbox row has its own line, and the row and the push open that alert',
    async (alertType) => {
      const { e, create, sendPush } = emitter();
      await e.emit({ ...base, alertType, message: URGENT_PUSH });
      const tap = { actionScreen: COACH_SAFETY_ALERT_SCREEN, actionParams: { alertId: 'a1' } };
      expect(create.mock.calls[0][0]).toMatchObject({
        body: URGENT_INBOX,
        payload: { alertId: 'a1', alertType, ...tap },
      });
      expect(sendPush.mock.calls[0][0]).toMatchObject({
        context: { safetyAlert: alertType, alertId: 'a1' },
      });
    },
  );

  it('owner 57q: each safety alert is one push of its own; only a critical one is urgent', async () => {
    // FR-1154: urgency is read from the severity, so a safety alert written as 'warning' would wait.
    const { e, sendPush } = emitter();
    const photo = { ...base, alertType: 'community_photo_safety', message: URGENT_PUSH };
    await e.emit(photo);
    await e.emit({ ...photo, alertId: 'a2', severity: 'warning' });
    await e.emit({ ...photo, alertId: 'a3', alertType: 'community_text_safety' });
    expect(sendPush.mock.calls[0][0]).toMatchObject({ urgent: true, dedupe_key: 'coach_alert:a1' });
    expect(sendPush.mock.calls[1][0]).toMatchObject({ dedupe_key: 'coach_alert:a2' });
    expect(sendPush.mock.calls[1][0]).not.toHaveProperty('urgent');
    expect(sendPush.mock.calls[2][0]).toMatchObject({
      urgent: true,
      dedupe_key: 'coach_alert:a3',
      body: URGENT_PUSH,
    });
  });

  it('any other alert is unchanged', async () => {
    const { e, create, sendPush } = emitter();
    await e.emit({ ...base, alertType: 'streak_dropped', message: 'Streak dropped.' });
    expect(create.mock.calls[0][0]).toMatchObject({ body: 'Streak dropped.' });
    expect(create.mock.calls[0][0].payload).not.toHaveProperty('actionScreen');
    // QUIET-ZERO: TGP's nightly run finds it, so its push keeps to the day.
    expect(sendPush.mock.calls[0][0]).toMatchObject({ context: { daytime: true } });
    expect(sendPush.mock.calls[0][0]).not.toHaveProperty('context.safetyAlert');
    expect(sendPush.mock.calls[0][0]).not.toHaveProperty('urgent');
    expect(sendPush.mock.calls[0][0]).not.toHaveProperty('dedupe_key');
  });
});

describe('alert storage', () => {
  it('onceAlertId is stable per key, UUID-shaped and differs across keys', () => {
    const a = onceAlertId('community_text_safety', 'key_1');
    expect(a).toBe(onceAlertId('community_text_safety', 'key_1'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(onceAlertId('community_text_safety', 'key_2'));
  });

  it('the photo alert skips the 24h window and keeps an id it is given', async () => {
    const prisma = {
      coachAlert: {
        findFirst: jest.fn(async () => ({ id: 'older' })),
        create: jest.fn(async ({ data }: { data: object }) => ({ ...data })),
      },
    };
    const svc = new CoachAlertsService(fakeOf<PrismaService>(prisma));
    const id = onceAlertId('community_photo_safety', 'key_1');
    await svc.createAlert({
      id,
      coachId: 'coach-1',
      clientId: 'client-1',
      alertType: 'community_photo_safety',
      message: URGENT_PUSH,
    });
    expect(prisma.coachAlert.findFirst).not.toHaveBeenCalled();
    expect(prisma.coachAlert.create.mock.calls[0][0]).toMatchObject({
      data: { id, message: URGENT_PUSH },
    });
  });
});

describe('the alert card in the action queue', () => {
  function queue(textName = 'Jane Doe') {
    const alerts = [
      {
        id: 'a-photo',
        coach_id: 'coach-1',
        client_id: 'client-1',
        alert_type: 'community_photo_safety',
        message: URGENT_PUSH,
        payload: { roman_message_id: 'm1' },
        created_at: new Date('2026-10-12T09:41:02Z'),
        acknowledged_at: null,
        client: { name: 'Jane Doe' },
      },
      {
        id: 'a-other',
        coach_id: 'coach-1',
        client_id: 'client-1',
        alert_type: 'bloodwork_review',
        message: 'New labs uploaded.',
        payload: null,
        created_at: new Date('2026-10-12T07:00:00Z'),
        acknowledged_at: null,
        client: { name: 'Jane Doe' },
      },
      {
        // No safety alert stores a message id; even one is never read.
        id: 'a-text',
        coach_id: 'coach-1',
        client_id: 'client-1',
        alert_type: 'community_text_safety',
        message: URGENT_PUSH,
        payload: { roman_message_id: 'm1' },
        created_at: new Date('2026-10-12T06:00:00Z'),
        acknowledged_at: null,
        client: { name: textName },
      },
    ];
    const prisma = {
      user: { findMany: jest.fn(async () => [{ id: 'client-1' }]) },
      coachAlert: {
        findMany: jest.fn(async (_a: unknown) => alerts),
        count: jest.fn(async () => alerts.length),
      },
      romanMessage: { findMany: jest.fn() },
      communityCohort: { findMany: jest.fn(async () => []) }, // FR-1152R3 B1: leads no public space
    };
    const svc = new CommandCenterService(
      fakeOf<PrismaService>(prisma),
      fakeOf<AdminPtmService>({}),
      fakeOf<CoachAlertsService>({}),
    );
    return { svc, prisma };
  }

  it('line 1 names the client by the first name; quote and sent_at stay in the answer as null, and no chat of Roman is read', async () => {
    const { svc, prisma } = queue();
    const out = await svc.getActionQueue('coach-1', {});
    expect(out.items[0]).toMatchObject({
      alert_type: 'community_photo_safety',
      message: PHOTO_LINE,
      quote: null,
      sent_at: null,
    });
    expect(out.items[1]).not.toHaveProperty('quote');
    expect(out.items[1].message).toBe('New labs uploaded.');
    expect(out.items[2]).toEqual({
      alert_id: 'a-text',
      client_id: 'client-1',
      client_name: 'Jane Doe',
      alert_type: 'community_text_safety',
      message: TEXT_LINE,
      created_at: '2026-10-12T06:00:00.000Z',
      dismissed_at: null,
      quote: null,
      sent_at: null,
    });
    expect(prisma.romanMessage.findMany).not.toHaveBeenCalled();
  });

  // The card's first name: a leading space or a one-word name still gives it;
  // with no word in the name, the name as it is.
  it.each([
    [' Jane Doe', 'Jane'],
    ['Jane', 'Jane'],
    ['  ', '  '],
  ])('the card names %j as %j', async (name, first) => {
    const { svc } = queue(name);
    const out = await svc.getActionQueue('coach-1', {});
    expect(out.items[2].message).toBe(TEXT_LINE.replace('Jane', first));
  });
});

// B1 (L-SB, b#946): only the client's current coach. A team assistant, a
// former coach and an old team's assistant after a move never see, count or
// dismiss a safety alert; other alert types keep the team rule. The fake
// evaluates the real where clauses.
describe('owner 4: the current coach only', () => {
  type Row = {
    id: string;
    coach_id: string;
    client_id: string;
    alert_type: string;
    message: string;
    payload: unknown;
    created_at: Date;
    acknowledged_at: Date | null;
  };
  function matches(row: Row & { client: { coach_id: string | null } }, w: any): boolean {
    if (!w) return true;
    if (w.AND && !w.AND.every((x: unknown) => matches(row, x))) return false;
    if (w.OR && !w.OR.some((x: unknown) => matches(row, x))) return false;
    if (w.id !== undefined && row.id !== w.id) return false;
    if (w.coach_id !== undefined && !(w.coach_id.in ?? [w.coach_id]).includes(row.coach_id))
      return false;
    if (w.client_id?.in && !w.client_id.in.includes(row.client_id)) return false;
    if (w.alert_type?.in && !w.alert_type.in.includes(row.alert_type)) return false;
    if (w.alert_type?.notIn && w.alert_type.notIn.includes(row.alert_type)) return false;
    if (w.acknowledged_at === null && row.acknowledged_at !== null) return false;
    if (w.client?.coach_id !== undefined && row.client.coach_id !== w.client.coach_id) return false;
    return true;
  }
  function world(clientCoach: string) {
    const users = [{ id: 'client-1', name: 'Jane Doe', coach_id: clientCoach }];
    const rows: Row[] = [
      ['a-safe', 'community_photo_safety', URGENT_PUSH, null],
      ['a-labs', 'bloodwork_review', 'New labs uploaded.', null],
      ['a-text', 'community_text_safety', URGENT_PUSH, null],
    ].map(([id, alert_type, message, payload]) => ({
      id: id as string,
      coach_id: 'coach-1',
      client_id: 'client-1',
      alert_type: alert_type as string,
      message: message as string,
      payload,
      created_at: new Date('2026-10-12T09:00:00Z'),
      acknowledged_at: null,
    }));
    const joined = () =>
      rows.map((r) => ({ ...r, client: { name: 'Jane Doe', coach_id: users[0].coach_id } }));
    const prisma = {
      coachAlert: {
        findMany: jest.fn(async ({ where }: { where: unknown }) =>
          joined().filter((r) => matches(r, where)),
        ),
        count: jest.fn(
          async ({ where }: { where: unknown }) => joined().filter((r) => matches(r, where)).length,
        ),
        findFirst: jest.fn(
          async ({ where }: { where: unknown }) => joined().find((r) => matches(r, where)) ?? null,
        ),
        updateMany: jest.fn(
          async ({ where, data }: { where: unknown; data: { acknowledged_at: Date } }) => {
            const hit = joined().filter((r) => matches(r, where));
            for (const h of hit)
              rows.find((r) => r.id === h.id)!.acknowledged_at = data.acknowledged_at;
            return { count: hit.length };
          },
        ),
      },
      // COACH-COUNT-BE: nobody here is archived.
      user: {
        findMany: jest.fn(async (a: { where: { id: { in: string[] } } }) =>
          users.filter((u) => a.where.id.in.includes(u.id)),
        ),
      },
      communityCohort: { findMany: jest.fn(async () => []) }, // FR-1152R3 B1: leads no public space
    };
    // Team scope: head coach-1 sees its roster; assistant sub-1 has an open
    // assignment to client-1 under head coach-1 (still open after a move).
    const scope = {
      getAuthorizedClientIds: jest.fn(async (id: string) =>
        id === 'sub-1' || users[0].coach_id === id ? ['client-1'] : [],
      ),
      getHeadCoachIdForSubCoach: jest.fn(async (id: string) => (id === 'sub-1' ? 'coach-1' : null)),
    };
    const svc = new CommandCenterService(
      fakeOf<PrismaService>(prisma),
      fakeOf<AdminPtmService>({}),
      new CoachAlertsService(fakeOf<PrismaService>(prisma)),
      fakeOf<SubCoachScopeService>(scope),
    );
    return { svc, rows, prisma };
  }
  const types = async (svc: CommandCenterService, caller: string) =>
    (await svc.getActionQueue(caller, {})).items.map((i) => i.alert_type);

  it('the current coach sees every safety alert, and can dismiss one', async () => {
    const { svc, rows } = world('coach-1');
    const out = await svc.getActionQueue('coach-1', {});
    expect(out.items.map((i) => i.alert_type)).toEqual([
      'community_photo_safety',
      'bloodwork_review',
      'community_text_safety',
    ]);
    await expect(svc.dismissAlert('a-safe', 'coach-1')).resolves.toEqual({ ok: true });
    expect(rows[0].acknowledged_at).not.toBeNull();
  });

  it('an assistant assigned to the client sees no safety alert, and cannot dismiss one', async () => {
    const { svc, rows } = world('coach-1');
    const out = await svc.getActionQueue('sub-1', {});
    expect(out.items.map((i) => i.alert_type)).toEqual(['bloodwork_review']);
    expect(out.total_pending).toBe(1);
    await expect(svc.dismissAlert('a-safe', 'sub-1')).rejects.toThrow('Alert not found');
    expect(rows[0].acknowledged_at).toBeNull();
    await expect(svc.dismissAlert('a-labs', 'sub-1')).resolves.toEqual({ ok: true });
  });

  it('after the client moves, the former coach and the old team assistant lose it at once', async () => {
    const { svc } = world('coach-2');
    expect(await types(svc, 'coach-1')).toEqual([]);
    expect(await types(svc, 'sub-1')).toEqual(['bloodwork_review']);
    await expect(svc.dismissAlert('a-text', 'sub-1')).rejects.toThrow('Alert not found');
    await expect(svc.dismissAlert('a-text', 'coach-1')).rejects.toThrow('Alert not found');
  });

  // Owner 57d: the tap of a push or inbox row reads that one alert by id.
  it('by id: the current coach gets the queue row, also after dismissing it', async () => {
    const { svc, rows } = world('coach-1');
    const item = await svc.getSafetyAlert('a-safe', 'coach-1');
    expect(item).toEqual((await svc.getActionQueue('coach-1', {})).items[0]);
    expect(item).toMatchObject({
      alert_id: 'a-safe',
      client_name: 'Jane Doe',
      alert_type: 'community_photo_safety',
      message: PHOTO_LINE,
      quote: null,
      sent_at: null,
    });
    rows[0].acknowledged_at = new Date('2026-10-12T10:00:00Z');
    await expect(svc.getSafetyAlert('a-safe', 'coach-1')).resolves.toMatchObject({
      dismissed_at: '2026-10-12T10:00:00.000Z',
    });
  });

  it('by id: an assistant, a former coach, or another alert type is the same 404', async () => {
    const team = world('coach-1');
    await expect(team.svc.getSafetyAlert('a-safe', 'sub-1')).rejects.toThrow('Alert not found');
    await expect(team.svc.getSafetyAlert('a-labs', 'coach-1')).rejects.toThrow('Alert not found');
    const moved = world('coach-2');
    await expect(moved.svc.getSafetyAlert('a-safe', 'coach-1')).rejects.toThrow('Alert not found');
    await expect(moved.svc.getSafetyAlert('a-safe', 'sub-1')).rejects.toThrow('Alert not found');
  });

  // B1 (FIX1030), owner 4: one current-coach rule on every path that reads or
  // changes a coach alert or its inbox row, for every alert type. Coach-1's
  // client has one alert of each type, each put in coach-1's inbox by the real
  // emitter, and coach-1 has two other inbox rows (a payout notice, a digest).
  // Control: coach-1 reaches all of it. Then the client moves to coach-2, and
  // coach-1 reaches none of the alerts at once; the two other rows stay.
  describe('after a move, the former coach loses every alert path at once', () => {
    type N = {
      id: string;
      user_id: string;
      kind: string;
      deep_link: string | null;
      read_at: Date | null;
      inbox_hidden: boolean;
    };
    const TYPES = ['community_photo_safety', 'community_text_safety', 'bloodwork_review'];
    async function world(move: boolean) {
      const users = [{ id: 'client-1', coach_id: 'coach-1' }];
      const rows: Row[] = TYPES.map((alert_type, i) => ({
        id: `a-${i}`,
        coach_id: 'coach-1',
        client_id: 'client-1',
        alert_type,
        message: 'Fixed line.',
        payload: null,
        created_at: new Date('2026-10-12T09:00:00Z'),
        acknowledged_at: null,
      }));
      const other = { user_id: 'coach-1', read_at: null, inbox_hidden: false };
      const inbox: N[] = [
        {
          ...other,
          id: 'n-payout',
          kind: NotificationKind.COACH_ALERT,
          deep_link: 'tgp://coach/payouts',
        },
        { ...other, id: 'n-digest', kind: 'coach_digest', deep_link: null },
      ];
      const hits = (where: unknown) => inbox.filter((r) => whereMatches(r, where));
      const joined = () =>
        rows.map((r) => ({ ...r, client: { name: 'Jane Doe', coach_id: users[0].coach_id } }));
      const prisma = {
        userBlock: { findMany: jest.fn(async () => []) },
        coachAlert: {
          findMany: jest.fn(async ({ where }: { where: unknown }) =>
            joined().filter((r) => matches(r, where)),
          ),
          count: jest.fn(
            async ({ where }: { where: unknown }) =>
              joined().filter((r) => matches(r, where)).length,
          ),
          findFirst: jest.fn(
            async ({ where }: { where: unknown }) =>
              joined().find((r) => matches(r, where)) ?? null,
          ),
          updateMany: jest.fn(
            async ({ where, data }: { where: unknown; data: { acknowledged_at: Date } }) => {
              const hit = joined().filter((r) => matches(r, where));
              for (const h of hit)
                rows.find((r) => r.id === h.id)!.acknowledged_at = data.acknowledged_at;
              return { count: hit.length };
            },
          ),
        },
        user: {
          findUnique: jest.fn(async () => ({ role: 'coach', coach_id: null })),
          // COACH-COUNT-BE: asked by coach, or by id for who is not archived (nobody here is).
          findMany: jest.fn(
            async ({ where }: { where: { coach_id?: string; id?: { in: string[] } } }) =>
              users.filter((u) => where.id?.in.includes(u.id) ?? u.coach_id === where.coach_id),
          ),
        },
        subCoachAssignment: { findMany: jest.fn(async () => []) },
        coachingSession: { findMany: jest.fn(async () => []) },
        communityCohort: { findMany: jest.fn(async () => []) }, // FR-1152R3 B1: leads no public space
        notification: {
          findMany: jest.fn(async ({ where, take }: { where: unknown; take: number }) =>
            hits(where).slice(0, take),
          ),
          count: jest.fn(async ({ where }: { where: unknown }) => hits(where).length),
          findFirst: jest.fn(async ({ where }: { where: unknown }) => hits(where)[0] ?? null),
          update: jest.fn(async ({ where, data }: { where: { id: string }; data: object }) =>
            Object.assign(inbox.find((r) => r.id === where.id)!, data),
          ),
          updateMany: jest.fn(async ({ where, data }: { where: unknown; data: object }) => ({
            count: hits(where).map((r) => Object.assign(r, data)).length,
          })),
        },
        checkIn: { groupBy: jest.fn(async () => []), count: jest.fn(async () => 0) },
        ptmPrediction: { groupBy: jest.fn(async () => []) },
        clientSignal: { groupBy: jest.fn(async () => []) },
        coachMessage: { count: jest.fn(async () => 0) },
      };
      const emitter = new CoachAlertEmitter(
        fakeOf<NotificationsService>({
          createNotification: async (n: Omit<N, 'id' | 'read_at' | 'inbox_hidden'>) =>
            inbox.push({ ...n, id: `n-${inbox.length}`, read_at: null, inbox_hidden: false }),
          sendPush: async () => null,
        }),
      );
      for (const r of rows) {
        await emitter.emit({
          coachId: r.coach_id,
          alertId: r.id,
          alertType: r.alert_type,
          message: r.message,
          severity: 'critical',
          clientUserId: r.client_id,
        });
      }
      const alerts = new CoachAlertsService(fakeOf<PrismaService>(prisma));
      const scope = {
        getAuthorizedClientIds: async (id: string) =>
          users.filter((u) => u.coach_id === id).map((u) => u.id),
        getHeadCoachIdForSubCoach: async () => null,
      };
      const cc = new CommandCenterService(
        fakeOf<PrismaService>(prisma),
        fakeOf<AdminPtmService>({}),
        alerts,
        fakeOf<SubCoachScopeService>(scope),
      );
      const alertInbox = inbox
        .filter((r) => r.deep_link === 'tgp://coach/clients/client-1')
        .map((r) => r.id);
      expect(alertInbox).toHaveLength(TYPES.length);
      if (move) users[0].coach_id = 'coach-2';
      return {
        ids: rows.map((r) => r.id),
        alertInbox,
        alerts: new CoachAlertsController(alerts),
        cc: new CommandCenterController(cc, fakeOf<ChurnInterventionService>({})),
        inbox: new NotificationsController(
          new RealNotificationsService(fakeOf<PrismaService>(prisma)),
        ),
      };
    }
    type W = Awaited<ReturnType<typeof world>>;
    const req = fakeOf<AuthedRequest>({ user: { id: 'coach-1' } });
    // How many of the ids the path serves; its 404 counts as none.
    const served = async (ids: string[], call: (id: string) => Promise<unknown>) => {
      let n = 0;
      for (const id of ids) {
        n += await call(id).then(
          () => 1,
          (e: unknown) => {
            if (e instanceof NotFoundException) return 0;
            throw e;
          },
        );
      }
      return n;
    };
    const PATHS: Array<[string, number, number, (w: W) => Promise<number>]> = [
      ['GET /coach/alerts', 3, 0, async (w) => (await w.alerts.list(req)).length],
      [
        'POST /coach/alerts/:id/acknowledge',
        3,
        0,
        (w) => served(w.ids, (id) => w.alerts.acknowledge(req, id)),
      ],
      [
        'GET /coach/command-center/overview (open alerts)',
        3,
        0,
        async (w) => (await w.cc.getOverview(req)).open_alerts,
      ],
      [
        'GET /coach/command-center/action-queue',
        3,
        0,
        async (w) => (await w.cc.getActionQueue(req)).items.length,
      ],
      [
        'GET /coach/command-center/action-queue/:alertId (safety types)',
        2,
        0,
        (w) => served(w.ids, (id) => w.cc.getSafetyAlert(req, id)),
      ],
      [
        'POST /coach/command-center/action-queue/:alertId/dismiss',
        3,
        0,
        (w) => served(w.ids, (id) => w.cc.dismissAlert(req, id)),
      ],
      [
        'GET /notifications (rows)',
        5,
        2,
        async (w) => (await w.inbox.listNotifications(req, {})).items.length,
      ],
      [
        'GET /notifications (unread count)',
        5,
        2,
        async (w) => (await w.inbox.listNotifications(req, {})).unreadCount,
      ],
      [
        'GET /notifications/unread-count',
        5,
        2,
        async (w) => (await w.inbox.getUnreadCount(req)).count,
      ],
      [
        'POST /notifications/:id/read',
        3,
        0,
        (w) => served(w.alertInbox, (id) => w.inbox.markRead(id, req)),
      ],
      [
        'POST /notifications/mark-all-read',
        5,
        2,
        async (w) => (await w.inbox.markAllRead(req)).updated,
      ],
    ];
    it.each(PATHS)(
      '%s: %i for the current coach, then %i once the client has moved',
      async (_path, before, after, run) => {
        expect(await run(await world(false))).toBe(before);
        expect(await run(await world(true))).toBe(after);
      },
    );
  });

  // Owner 57q and the team chain: the alert is written to the client's coach
  // of record, which can be a team sub-coach. The real SubCoachScopeService:
  // head coach-1 has seats for sub-1 and sub-2; each coaches one client.
  function team() {
    const users = [
      { id: 'coach-1', role: 'coach', coach_id: null, name: 'Head' },
      { id: 'sub-1', role: 'coach', coach_id: 'coach-1', name: 'Sub one' },
      { id: 'sub-2', role: 'coach', coach_id: 'coach-1', name: 'Sub two' },
      { id: 'client-1', role: 'student', coach_id: 'sub-1', name: 'Jane Doe' },
      { id: 'client-2', role: 'student', coach_id: 'sub-2', name: 'Sam Lee' },
      { id: 'client-3', role: 'student', coach_id: 'coach-1', name: 'Ana Ruiz' },
    ];
    const rows: Row[] = [
      ['a-sub1', 'sub-1', 'client-1'],
      ['a-sub2', 'sub-2', 'client-2'],
      ['a-head', 'coach-1', 'client-3'],
    ].map(([id, coach_id, client_id]) => ({
      id,
      coach_id,
      client_id,
      alert_type: 'community_photo_safety',
      message: URGENT_PUSH,
      payload: null,
      created_at: new Date('2026-10-12T09:00:00Z'),
      acknowledged_at: null,
    }));
    const joined = () =>
      rows.map((r) => {
        const c = users.find((u) => u.id === r.client_id)!;
        return { ...r, client: { name: c.name, coach_id: c.coach_id } };
      });
    const prisma = {
      userBlock: { findMany: jest.fn(async () => []) },
      user: {
        findUnique: jest.fn(
          async ({ where }: { where: { id: string } }) =>
            users.find((u) => u.id === where.id) ?? null,
        ),
        findMany: jest.fn(async ({ where }: { where: { coach_id: string } }) =>
          users.filter((u) => u.role === 'student' && u.coach_id === where.coach_id),
        ),
      },
      teamSubCoachAssignment: {
        findFirst: jest.fn(
          async ({ where }: { where: { head_coach_id: string; sub_coach_id: string } }) =>
            where.head_coach_id === 'coach-1' && ['sub-1', 'sub-2'].includes(where.sub_coach_id)
              ? { id: 'seat' }
              : null,
        ),
      },
      subCoachAssignment: { findMany: jest.fn(async () => []) },
      communityCohort: { findMany: jest.fn(async () => []) }, // FR-1152R3 B1: leads no public space
      coachAlert: {
        findMany: jest.fn(async ({ where }: { where: unknown }) =>
          joined().filter((r) => matches(r, where)),
        ),
        count: jest.fn(
          async ({ where }: { where: unknown }) => joined().filter((r) => matches(r, where)).length,
        ),
        findFirst: jest.fn(
          async ({ where }: { where: unknown }) => joined().find((r) => matches(r, where)) ?? null,
        ),
        updateMany: jest.fn(
          async ({ where, data }: { where: unknown; data: { acknowledged_at: Date } }) => {
            const hit = joined().filter((r) => matches(r, where));
            for (const h of hit)
              rows.find((r) => r.id === h.id)!.acknowledged_at = data.acknowledged_at;
            return { count: hit.length };
          },
        ),
      },
      checkIn: { groupBy: jest.fn(async () => []), count: jest.fn(async () => 0) },
      ptmPrediction: { groupBy: jest.fn(async () => []) },
      clientSignal: { groupBy: jest.fn(async () => []) },
      coachMessage: { count: jest.fn(async () => 0) },
    };
    const db = fakeOf<PrismaService>(prisma);
    const svc = new CommandCenterService(
      db,
      fakeOf<AdminPtmService>({}),
      new CoachAlertsService(db),
      new SubCoachScopeService(db),
    );
    return { svc, rows, prisma };
  }
  const ids = async (svc: CommandCenterService, caller: string) => {
    const out = await svc.getActionQueue(caller, {});
    const overview = await svc.getOverview(caller);
    return {
      ids: out.items.map((i) => i.alert_id),
      total: out.total_pending,
      open: overview.open_alerts,
    };
  };

  it('a team sub-coach sees, counts, opens and dismisses the safety alert written to them', async () => {
    const { svc, rows } = team();
    expect(await ids(svc, 'sub-1')).toEqual({ ids: ['a-sub1'], total: 1, open: 1 });
    await expect(svc.getSafetyAlert('a-sub1', 'sub-1')).resolves.toMatchObject({
      alert_id: 'a-sub1',
      client_name: 'Jane Doe',
      quote: null,
    });
    await expect(svc.dismissAlert('a-sub1', 'sub-1')).resolves.toEqual({ ok: true });
    expect(rows[0].acknowledged_at).not.toBeNull();
    expect(await ids(svc, 'sub-1')).toEqual({ ids: [], total: 0, open: 0 });
  });

  it('another sub-coach on the same team never sees, opens or dismisses it', async () => {
    const { svc, rows } = team();
    expect(await ids(svc, 'sub-2')).toEqual({ ids: ['a-sub2'], total: 1, open: 1 });
    await expect(svc.getSafetyAlert('a-sub1', 'sub-2')).rejects.toThrow('Alert not found');
    await expect(svc.dismissAlert('a-sub1', 'sub-2')).rejects.toThrow('Alert not found');
    expect(rows[0].acknowledged_at).toBeNull();
  });

  it('the head coach is unchanged: their own alerts, read under their own id only', async () => {
    const { svc, prisma } = team();
    expect(await ids(svc, 'coach-1')).toEqual({ ids: ['a-head'], total: 1, open: 1 });
    expect(prisma.coachAlert.findMany.mock.calls[0][0]).toMatchObject({
      where: { coach_id: 'coach-1' },
    });
    await expect(svc.dismissAlert('a-head', 'coach-1')).resolves.toEqual({ ok: true });
  });
});

// B1 (L-OB, b#946): the push worker re-renders the lock screen from the
// stored context at send time, so the safety line must survive the outbox.
// Real emitter, NotificationsService and PushDeliveryService; Expo mocked.
describe('the coach phone receives the safety push line', () => {
  const TOKEN = 'ExponentPushToken[abcdefghijklmnopqrstuv]';
  const AFTERNOON = new Date('2026-06-02T18:00:00Z'); // 14:00 New York
  let clock = AFTERNOON;
  class Clocked extends PushDeliveryService {
    protected now(): Date {
      return clock;
    }
  }
  function phone(at: Date, hours: Record<string, unknown> = PICKED_21_TO_8) {
    clock = at;
    const w = pushOutboxWorld({
      now: () => clock,
      tokens: { 'coach-1': TOKEN },
      prefs: {
        'coach-1': {
          timezone: 'America/New_York',
          timezone_updated_at: new Date('2026-06-01T00:00:00Z'),
          ...hours,
        },
      },
    });
    const db = {
      ...w.db,
      notification: {
        create: jest.fn(async ({ data }: { data: object }) => ({ id: 'n1', ...data })),
      },
    };
    const send = jest.fn(async (m: ExpoPushMessage[]) =>
      m.map((_, i) => ({ status: 'ok' as const, id: `t-${i}` })),
    );
    const delivery = new Clocked(fakeOf<PrismaService>(Object.create(db)), {
      send,
      getReceipts: jest.fn(async () => ({})),
    });
    delivery.autoDrain = false;
    const notifications = new RealNotificationsService(
      fakeOf<PrismaService>(Object.create(db)),
      undefined,
      undefined,
      delivery,
    );
    const emit = (alertType: string, message: string, alertId = 'a1', severity = 'critical') =>
      new CoachAlertEmitter(notifications).emit({
        coachId: 'coach-1',
        alertId,
        alertType,
        severity, // FR-1154: urgency is read from it.
        message,
        clientUserId: 'client-1',
      });
    return { rows: w.rows, delivery, send, emit };
  }
  async function deliver(alertType: string, message: string) {
    const p = phone(AFTERNOON);
    await p.emit(alertType, message);
    expect(await p.delivery.drain()).toBe(1);
    return p.send.mock.calls[0][0][0];
  }

  it.each(['community_photo_safety', 'community_text_safety'])(
    '%s: the exact line under "Client update", opening that alert',
    async (alertType) => {
      const sent = await deliver(alertType, URGENT_PUSH);
      expect(sent).toMatchObject({ to: TOKEN, title: 'Client update', body: URGENT_PUSH });
      expect(sent.data).toMatchObject({
        actionScreen: COACH_SAFETY_ALERT_SCREEN,
        actionParams: { alertId: 'a1' },
        kind: NotificationKind.COACH_ALERT,
      });
    },
  );

  it('any other coach alert keeps the generic line', async () => {
    const sent = await deliver('streak_dropped', 'Streak dropped.');
    expect(sent.body).toBe('There is a new update about a client. Open the app to see it.');
    expect(sent.data).toMatchObject({ actionScreen: 'NotificationCenter' });
  });

  // Owner 57q and QUIET-ZERO: this coach picked quiet hours from 21:00 to 08:00 in their zone (New York).
  const NIGHT = new Date('2026-06-03T02:00:00Z'); // 22:00
  const DAWN = new Date('2026-06-03T11:59:00Z'); // 07:59
  const MORNING = new Date('2026-06-03T12:00:00Z'); // 08:00

  it.each([
    ['22:00', 'community_photo_safety', NIGHT],
    ['07:59', 'community_photo_safety', DAWN],
    ['22:00', 'community_text_safety', NIGHT],
  ])('at %s the %s push goes out at once', async (_label, alertType, at) => {
    const p = phone(at);
    await p.emit(alertType, URGENT_PUSH);
    expect(p.rows[0]).toMatchObject({ urgent: true, not_before: at, deferred_reason: null });
    expect(await p.delivery.drain()).toBe(1);
    expect(p.send.mock.calls[0][0][0]).toMatchObject({ body: URGENT_PUSH });
  });

  it('at 22:00, with no quiet hours picked, the push of a safety alert that is not critical goes out at once', async () => {
    const p = phone(NIGHT, {});
    await p.emit('community_photo_safety', URGENT_PUSH, 'a-calm', 'warning');
    expect(await p.delivery.drain()).toBe(1);
    expect(p.send.mock.calls[0][0][0]).toMatchObject({ body: URGENT_PUSH });
  });

  it.each([
    ['22:00', NIGHT],
    ['07:59', DAWN],
  ])(
    'at %s the push of a safety alert that is not critical waits until 08:00, the end of the picked hours',
    async (_label, at) => {
      const p = phone(at);
      await p.emit('community_photo_safety', URGENT_PUSH, 'a-calm', 'warning');
      expect(p.rows[0]).toMatchObject({
        urgent: false,
        not_before: MORNING,
        deferred_reason: 'quiet_hours',
      });
      expect(await p.delivery.drain()).toBe(0);
      expect(p.send).not.toHaveBeenCalled();
      clock = MORNING;
      expect(await p.delivery.drain()).toBe(1);
      expect(p.send.mock.calls[0][0][0]).toMatchObject({ body: URGENT_PUSH });
    },
  );

  it.each([
    ['before it', ['calm', 'urgent']],
    ['while it waits to be sent', ['urgent', 'calm']],
    ['just after it was sent', ['urgent', 'send', 'calm']],
  ])(
    'at 22:00, a safety alert that is not critical, %s, leaves the urgent push whole and waits until 08:00, the end of the picked hours',
    async (_label, steps) => {
      const p = phone(NIGHT);
      for (const step of steps) {
        if (step === 'urgent') await p.emit('community_text_safety', URGENT_PUSH, 'a-urgent');
        if (step === 'calm')
          await p.emit('community_photo_safety', URGENT_PUSH, 'a-calm', 'warning');
        if (step === 'send') await p.delivery.drain();
      }
      await p.delivery.drain();
      const sent = () =>
        p.send.mock.calls.map(([[m]]) => [
          m.body,
          (m.data as { actionParams?: unknown }).actionParams,
        ]);
      expect(sent()).toEqual([[URGENT_PUSH, { alertId: 'a-urgent' }]]);
      expect(p.rows.find((r) => !r.urgent)).toMatchObject({
        not_before: MORNING,
        deferred_reason: 'quiet_hours',
      });
      clock = MORNING;
      await p.delivery.drain();
      expect(sent()).toEqual([
        [URGENT_PUSH, { alertId: 'a-urgent' }],
        [URGENT_PUSH, { alertId: 'a-calm' }],
      ]);
    },
  );

  // EDPUSH (owner 57q): a safety push that waits for 08:00 waits on its own
  // row. An ordinary coach alert for the same client (same collapse key)
  // never takes it over, and it never takes over the ordinary one.
  const OTHER_PUSH = 'There is a new update about a client. Open the app to see it.';
  const lines = (p: ReturnType<typeof phone>) =>
    p.send.mock.calls.map(([[m]]) => [m.body, (m.data as { actionParams?: unknown }).actionParams]);

  it.each([
    ['then an ordinary coach alert', ['calm', 'other']],
    ['after an ordinary coach alert', ['other', 'calm']],
  ])(
    'at 22:00, a safety alert that is not critical %s: at 08:00 both arrive, each with its own line',
    async (_label, steps) => {
      const p = phone(NIGHT);
      for (const step of steps) {
        if (step === 'calm')
          await p.emit('community_photo_safety', URGENT_PUSH, 'a-calm', 'warning');
        if (step === 'other') await p.emit('streak_dropped', 'Streak dropped.', 'a-other');
      }
      expect(p.rows).toHaveLength(2);
      expect(p.rows.find((r) => r.dedupe_key === 'coach_alert:a-calm')).toMatchObject({
        urgent: false,
        not_before: MORNING,
        deferred_reason: 'quiet_hours',
      });
      expect(await p.delivery.drain()).toBe(0);
      clock = MORNING;
      expect(await p.delivery.drain()).toBe(2);
      expect(lines(p)).toHaveLength(2);
      expect(lines(p)).toEqual(
        expect.arrayContaining([
          [URGENT_PUSH, { alertId: 'a-calm' }],
          [OTHER_PUSH, undefined],
        ]),
      );
    },
  );

  it('at 08:00, an ordinary coach alert just after the held safety push was sent is not folded into it', async () => {
    const p = phone(NIGHT);
    await p.emit('community_photo_safety', URGENT_PUSH, 'a-calm', 'warning');
    clock = MORNING;
    expect(await p.delivery.drain()).toBe(1);
    clock = new Date(MORNING.getTime() + 20_000);
    await p.emit('streak_dropped', 'Streak dropped.', 'a-other');
    expect(await p.delivery.drain()).toBe(1);
    expect(lines(p)).toEqual([
      [URGENT_PUSH, { alertId: 'a-calm' }],
      [OTHER_PUSH, undefined],
    ]);
  });
});

describe('GET /coach/command-center/action-queue/:alertId (owner 57d)', () => {
  it('reads that one alert for the signed-in coach', async () => {
    const getSafetyAlert = jest.fn(async () => ({ alert_id: 'a1' }));
    const controller = new CommandCenterController(
      fakeOf<CommandCenterService>({ getSafetyAlert }),
      fakeOf<ChurnInterventionService>({}),
    );
    expect(Reflect.getMetadata('path', CommandCenterController.prototype.getSafetyAlert)).toBe(
      'action-queue/:alertId',
    );
    const req = fakeOf<AuthedRequest>({ user: { id: 'coach-1' } });
    await expect(controller.getSafetyAlert(req, 'a1')).resolves.toEqual({
      alert_id: 'a1',
    });
    expect(getSafetyAlert).toHaveBeenCalledWith('a1', 'coach-1');
  });
});
