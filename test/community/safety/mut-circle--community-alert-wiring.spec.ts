/**
 * COMMUNITY-ALERT-BE: the check of a community text and the alert service in the running app. The other suites build
 * both by hand, so they saw neither a circle of files that keeps the app from starting nor a check that finds no alert
 * service there: a failed alert is one log line, and nobody would be told.
 */
import 'reflect-metadata';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../../src/app.module';
import { CoachAlertsService } from '../../../src/coach/coach-alerts.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

/** The files of the circle, each with its class and a class that Nest must give it (a lost one is undefined or Object). */
const FILES = [
  ['community/safety/community-safety.service', 'CommunitySafetyService', 'PrismaService'],
  ['coach/coach-alerts.service', 'CoachAlertsService', 'CoachAlertEmitter'],
  ['notifications/emitters/coach-alert.emitter', 'CoachAlertEmitter', 'NotificationsService'],
  ['notifications/notifications.service', 'NotificationsService', 'PushDeliveryService'],
  ['notifications/push/push-delivery.service', 'PushDeliveryService', 'PrismaService'],
  [
    'community/space-reads/community-space-reads.service',
    'CommunitySpaceReadsService',
    'CommunitySafetyService',
  ],
] as const;

jest.mock('../../../src/ptm/ptm-recompute.service', () => {
  jest.requireActual('../../../src/coach/coach-alerts.service');
  return jest.requireActual('../../../src/ptm/ptm-recompute.service');
});

describe('CONTROL, the circle back: the check of a community text in the running app', () => {
  jest.setTimeout(60_000);

  it('10: it finds the one alert service of the app, and the alert is written there', async () => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const writer = app.get(CoachAlertsService, { strict: false });
    const createAlert = jest
      .spyOn(writer, 'createAlert')
      .mockResolvedValue(stub({ id: 'alert-1' }));
    const found = Reflect.get(app.get(CommunitySafetyService, { strict: false }), 'moduleRef');
    const db = stub<PrismaService>({
      user: { findUnique: async () => ({ role: 'student', coach_id: 'coach-1' }) },
      communityWorkspace: { findUnique: async () => null },
      userBlock: { findMany: async () => [] },
    });
    const safety = new CommunitySafetyService(db, found as ModuleRef);
    const told = await safety.alertLeaders('community_text_safety', {
      posterId: 'client-1',
      place: ['community-1', 'space-1'],
    });
    expect(told).toBe(true);
    expect(createAlert.mock.calls.map(([a]) => [a.coachId, a.clientId, a.alertType])).toEqual([
      ['coach-1', 'client-1', 'community_text_safety'],
    ]);
    await app.close();
  });

  it.each(FILES)('%s loaded first: every class of the circle knows what it is given', (first) => {
    jest.isolateModules(() => {
      jest.requireActual(`../../../src/${first}`);
      for (const [file, name, needs] of FILES) {
        const loaded: Record<string, object> = jest.requireActual(`../../../src/${file}`);
        const given: Array<{ name: string } | undefined> = Reflect.getMetadata(
          'design:paramtypes',
          loaded[name],
        );
        expect([name, given.map((t) => t?.name)]).toEqual([name, expect.arrayContaining([needs])]);
      }
    });
  });
});
