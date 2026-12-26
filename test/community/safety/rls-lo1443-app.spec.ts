// Review seat LO, round 1: the real app over the real database, and the load order of the files that stood in a circle.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { appendFileSync } from 'fs';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ORDINARY, SELF_HARM } from './crisis-text-world';

const url = process.env.TEST_DATABASE_URL!;
const say = (label: string, v: unknown) => appendFileSync('/tmp/rls-suites/lo1443.txt', `LO ${label}: ${JSON.stringify(v)}\n`);

describe('LO 1443: the running app', () => {
  jest.setTimeout(240_000);

  it('A each file of the old circle loaded first: every class knows what it is given', () => {
    const files = {
      push: '../../../src/notifications/push/push-delivery.service',
      still: '../../../src/community/space-push/space-push-still-due',
      safety: '../../../src/community/safety/community-safety.service',
      alerts: '../../../src/coach/coach-alerts.service',
      emitter: '../../../src/notifications/emitters/coach-alert.emitter',
      notif: '../../../src/notifications/notifications.service',
      ptm: '../../../src/ptm/ptm-recompute.service',
      notifModule: '../../../src/notifications/notifications.module',
      community: '../../../src/community/community.module',
    };
    const out: Record<string, string> = {};
    for (const [first, path] of Object.entries(files)) {
      jest.isolateModules(() => {
        require(path);
        const given = [['push', 'PushDeliveryService'], ['safety', 'CommunitySafetyService'], ['alerts', 'CoachAlertsService'], ['emitter', 'CoachAlertEmitter'], ['notif', 'NotificationsService']].map(([f, n]) => {
          const types = (Reflect.getMetadata('design:paramtypes', require(files[f as keyof typeof files])[n]) ?? []) as Array<{ name?: string } | undefined>;
          return `${n}(${types.map((t) => t?.name ?? 'NOTHING').join(',')})`;
        });
        out[first] = `${given.join(' ')} token:${typeof require(files.ptm).COACH_ALERTS_SERVICE}`;
      });
    }
    say('load order: what each class is given', [...new Set(Object.values(out))]);
    expect(new Set(Object.values(out)).size).toBe(1);
    expect(out.push).toContain('CoachAlertEmitter(NotificationsService)');
    expect(out.push).toContain('CoachAlertsService(PrismaService,CoachAlertEmitter)');
    expect(out.push).toContain('token:symbol');
  });

  it('B every check in the app finds the one alert service; a post written through the app rings', async () => {
    process.env.DATABASE_URL = url;
    process.env.FEATURE_COMMUNITY_API = 'true';
    const realFetch = global.fetch;
    global.fetch = (async () => { throw new Error('no network in this test'); }) as any;
    const { AppModule } = require('../../../src/app.module');
    const { CoachAlertsService } = require('../../../src/coach/coach-alerts.service');
    const { CommunitySafetyService } = require('./../../../src/community/safety/community-safety.service');
    const { CommunityPostsService } = require('../../../src/community/posts/community-posts.service');
    const { PushDeliveryService } = require('../../../src/notifications/push/push-delivery.service');
    const { PrismaService } = require('../../../src/prisma.service');
    const { COACH_ALERTS_SERVICE } = require('../../../src/ptm/ptm-recompute.service');
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const delivery: any = app.get(PushDeliveryService, { strict: false });
    delivery.autoDrain = false; // nothing leaves this test
    const one = app.get(CoachAlertsService, { strict: false });
    const found: string[] = [];
    for (const m of app.get(ModulesContainer).values()) {
      const p: any = [...m.providers.values()].find((w: any) => w.metatype === CommunitySafetyService);
      if (p) found.push(`${m.metatype.name}:${p.instance.moduleRef.get(COACH_ALERTS_SERVICE, { strict: false }) === one}`);
    }
    say('modules with a check, and whether it finds the one alert service', found);
    expect(found.length).toBeGreaterThan(5);
    expect(found.filter((f) => !f.endsWith(':true'))).toEqual([]);
    const db: any = app.get(PrismaService, { strict: false });
    const [coach, client, ws, space] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const [i, role, c] of [[coach, 'coach', null], [client, 'student', coach]] as const)
      await db.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id","expo_push_token")
        VALUES (${i}, ${randomUUID()}, ${`lo-app-${i}`}, 'Someone Here', ${role}::"Role", ${c}, ${`ExponentPushToken[${i.replace(/-/g, '').slice(0, 22)}]`})`;
    await db.$executeRaw`INSERT INTO "community_workspaces" ("id","coach_id","name","slug","updated_at") VALUES (${ws}::uuid, ${coach}, 'W', ${`lo-app-${ws.slice(0, 8)}`}, now())`;
    await db.$executeRaw`INSERT INTO "community_cohorts" ("id","workspace_id","name","kind","posting_policy","visibility","status","updated_at") VALUES (${space}::uuid, ${ws}::uuid, 'One', 'chat', 'all', 'clients', 'active', now())`;
    await db.$executeRaw`INSERT INTO "community_memberships" ("id","workspace_id","cohort_id","user_id","role","status","updated_at") VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space}::uuid, ${client}, 'student', 'active', now())`;
    const posts: any = app.get(CommunityPostsService, { strict: false });
    const got = await posts.create({ id: client, role: 'student', coach_id: coach }, ws, { title: ORDINARY, body: SELF_HARM });
    expect(got.crisis_flag).toBe(true);
    for (let i = 0; i < 100 && (await db.pushOutbox.count({ where: { user_id: coach } })) < 1; i += 1) await new Promise((r) => setTimeout(r, 50));
    const res = {
      alert: await db.coachAlert.count({ where: { coach_id: coach, client_id: client, alert_type: 'community_text_safety' } }),
      inbox: await db.notification.count({ where: { user_id: coach } }),
      push: await db.pushOutbox.count({ where: { user_id: coach, urgent: true } }),
    };
    say('the running app, one post', res);
    expect(res).toEqual({ alert: 1, inbox: 1, push: 1 });
    global.fetch = realFetch;
    await db.$disconnect();
  });
});
