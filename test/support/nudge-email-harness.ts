// NUDGE-LINKS-BE - sends one reminder through the real NudgeEngineService,
// NotificationsService and EmailService. Only the database (StatefulPrisma),
// the in-app row, the push and the mail provider's HTTP call are doubles, so
// `mails` holds what the provider would have received.
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { EmailService } from '../../src/email/email.service';
import { NudgeEngineService } from '../../src/notifications/nudges/nudge-engine.service';
import { NudgeTriggerType } from '../../src/notifications/nudges/nudge.types';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { answerAccountLock } from './account-lock';
import { StatefulPrisma } from './stateful-prisma';

export const NUDGE_USER = 'user-1';
/** Noon in Los Angeles: outside the reminders' quiet hours. */
export const NUDGE_NOON = new Date('2026-12-22T20:00:00Z');

export interface SentMail {
  to: string;
  subject: string;
  html: string;
  headers?: Record<string, string>;
}

/** The four reminders: trigger, template, own email switch, the email's own name. */
export const REMINDERS = [
  {
    trigger: NudgeTriggerType.MISSED_CHECKIN,
    template: 'nudge-missed-checkin',
    column: 'nudge_missed_checkin_email',
    name: 'check-in reminder emails',
  },
  {
    trigger: NudgeTriggerType.STREAK_BROKEN,
    template: 'nudge-streak-broken',
    column: 'nudge_practice_paused_email',
    name: 'practice reminder emails',
  },
  {
    trigger: NudgeTriggerType.ONBOARDING_ABANDONED,
    template: 'nudge-onboarding-abandoned',
    column: 'nudge_onboarding_abandoned_email',
    name: 'setup reminder emails',
  },
  {
    trigger: NudgeTriggerType.INACTIVE,
    template: 'nudge-inactive',
    column: 'nudge_inactive_email',
    name: 'emails after a quiet week',
  },
] as const;

/** Link targets of an email, as a mail app reads them. */
export function hrefs(html: string): string[] {
  return [...html.matchAll(/href=["']([^"']*)["']/g)].map((m) => m[1].replace(/&#x3D;/g, '='));
}

export async function nudgeEmailHarness(savedPreferences: Record<string, unknown> | null) {
  const db = new StatefulPrisma();
  db.model('user');
  db.model('emailSendLog', [['id'], ['idempotency_key']]);
  db.model('nudgeLog', [['id'], ['user_id', 'trigger_type', 'signal_key']]);
  db.model('notificationPreferences', [['id'], ['user_id']]);
  answerAccountLock(db);
  await db.user.create({ data: { id: NUDGE_USER, email: 'jane@example.com', name: 'Jane Lee' } });
  if (savedPreferences) {
    await db.notificationPreferences.create({ data: { user_id: NUDGE_USER, ...savedPreferences } });
  }

  const mails: SentMail[] = [];
  const realFetch = global.fetch;
  const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    // Only this machine's own test server is reached; every other host is refused.
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (url !== 'https://api.resend.com/emails') throw new Error('unexpected host in a test');
    mails.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: `mail-${mails.length}` }), { status: 200 });
  });

  const config = new ConfigService({
    EMAIL_TRANSPORT: 'resend',
    RESEND_API_KEY: 'test-key',
    EMAIL_FROM_ADDRESS: 'team@example.com',
    APP_URL: 'https://app-url.invalid',
  });
  const prisma: PrismaService = Object.assign(Object.create(PrismaService.prototype), db);
  const notifications = new NotificationsService(prisma);
  const inapp = jest
    .spyOn(notifications, 'createNotification')
    .mockImplementation(async () => null);
  const push = jest
    .spyOn(notifications, 'pushToUser')
    .mockResolvedValue({ delivered: true } as Awaited<
      ReturnType<NotificationsService['pushToUser']>
    >);

  const mod = await Test.createTestingModule({
    providers: [
      NudgeEngineService,
      { provide: PrismaService, useValue: prisma },
      { provide: NotificationsService, useValue: notifications },
      { provide: EmailService, useValue: new EmailService(prisma, config) },
      { provide: ConfigService, useValue: config },
    ],
  }).compile();
  const engine = mod.get(NudgeEngineService);

  return {
    db,
    mails,
    notifications,
    inapp,
    push,
    preferences: () => db.notificationPreferences.rows as Array<Record<string, unknown>>,
    send: (trigger: NudgeTriggerType, signalKey = `${trigger}:2026-12-22`) =>
      engine.process(
        { user_id: NUDGE_USER, trigger_type: trigger, signal_key: signalKey },
        NUDGE_NOON,
      ),
    restore: () => fetchSpy.mockRestore(),
  };
}
