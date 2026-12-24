// JOIN-LINK-FREE-BE, second part (Apple's rule on blocking) - a client locked out after a failed
// payment can write to the coach, so the same client can block the coach, unblock, read the own block
// list and read the own coach's name for that page. Exactly those four routes open; every neighbour
// stays locked. Real HTTP: the real MessagesSafetyController with its real service and the real
// ClientPackagesController, behind the real DunningLockoutGuard in the order of app.module.ts. Only the
// sign-in is a stand-in (it attaches the caller, as JwtAuthGuard does). Synthetic ids only.
import 'reflect-metadata';
import * as http from 'http';
import type { AddressInfo } from 'node:net';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { DunningLockoutGuard } from '../src/checkout/dunning-v2/dunning-lockout.guard';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { MessagesSafetyController } from '../src/messages-safety/messages-safety.controller';
import { MessagesSafetyService } from '../src/messages-safety/messages-safety.service';
import { ClientPackagesController } from '../src/packages/packages.controller';
import { PackagesService } from '../src/packages/packages.service';
import { TrialUsageService } from '../src/packages/trials/trial-usage.service';
import { PrismaService } from '../src/prisma.service';
import { StatefulPrisma } from './support/stateful-prisma';

const COACH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOCKED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PAID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('a client locked out after a failed payment can block the coach, and nothing beside it opens', () => {
  const db = new StatefulPrisma();
  let app: INestApplication;
  let port = 0;
  const prior = process.env.FEATURE_DUNNING_V2;

  beforeAll(async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    db.model('user');
    db.model('userBlock', [['id'], ['blocker_id', 'blocked_id']]);
    db.model('clientPurchase');
    db.relations.profile = () => null;
    const list = db.userBlock.findMany;
    db.userBlock.findMany = async (args: { where: object; orderBy?: object }) =>
      (await list({ where: args.where, orderBy: args.orderBy })).map(
        (r: { blocked_id: string }) => ({
          ...r,
          blocked: db.state.user.find((u) => u.id === r.blocked_id),
        }),
      );
    db.dunningState = {
      findFirst: async ({ where }: { where: { purchase: { client_user_id: string } } }) =>
        where.purchase.client_user_id === LOCKED ? { id: 'ds-1', purchase_id: 'cp-1' } : null,
    };
    const signIn = {
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = db.state.user.find((u) => u.id === req.headers['x-caller']);
        return true;
      },
    };
    const module = await Test.createTestingModule({
      controllers: [MessagesSafetyController, ClientPackagesController],
      providers: [
        MessagesSafetyService,
        { provide: PrismaService, useValue: db },
        { provide: AuditService, useValue: { write: async () => undefined } },
        { provide: AnalyticsService, useValue: { capture: () => undefined } },
        { provide: PackagesService, useValue: { listPublicForCoach: async () => [] } },
        { provide: TrialUsageService, useValue: { offersForClient: async () => new Map() } },
        { provide: APP_GUARD, useValue: signIn },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: DunningLockoutGuard },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => {
    await app?.close();
    if (prior === undefined) delete process.env.FEATURE_DUNNING_V2;
    else process.env.FEATURE_DUNNING_V2 = prior;
  });
  beforeEach(() => {
    db.state.userBlock = [];
    db.state.user = [
      { id: COACH, role: 'coach', name: 'Kim Rivera', coach_id: null },
      { id: OTHER, role: 'coach', name: 'Lee Park', coach_id: null },
      { id: LOCKED, role: 'student', name: 'Ana Lima', coach_id: COACH },
      { id: PAID, role: 'student', name: 'Ben Ode', coach_id: COACH },
    ];
  });

  /** The path goes out exactly as written: no client tidies it up on the way. */
  const call = (method: string, path: string, caller = LOCKED) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const headers = { 'x-caller': caller };
      const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }),
        );
      });
      req.on('error', reject);
      req.end();
    });

  it.each([
    ['POST', `/API/Users/${COACH}/BLOCK`, [201]],
    ['POST', `/api/users/${COACH}/block?x=1&y=/users/me`, [201]],
    ['POST', `/api/users/${COACH.toUpperCase()}/block`, [201, 404]],
    ['GET', '/API/USERS/BLOCKS?blocker_id=1', [200]],
    ['GET', '/API/V1/CLIENTS/ME/COACH', [200]],
    ['POST', `/api/users/${LOCKED}/block`, [400]],
    ['POST', '/api/users/aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa/block', [400]],
    ['POST', '/api/users/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/block', [404]],
    ['DELETE', `/api/users/${OTHER}/block`, [200]],
  ])('open in the guard and in the router: %s %s', async (method, path, want) => {
    const res = await call(method, path);
    expect(want).toContain(res.status);
    for (const b of db.state.userBlock) expect(b).toMatchObject({ blocker_id: LOCKED });
  });

  it.each([
    ['POST', '/api/users/%61aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/block'],
    ['POST', `/api/users/${COACH}/%62lock`],
    ['POST', `/api/users//${COACH}/block`],
    ['POST', `//api/users/${COACH}/block`],
    ['POST', `/api/users/${COACH}/block//`],
    ['POST', `/api/users/${COACH}/block%2F`],
    ['POST', `/api/users/./${COACH}/block`],
    ['POST', `/api/users/${COACH}/../${COACH}/block`],
    ['POST', `/api/v1/users/${COACH}/block`],
    ['POST', `/api/api/users/${COACH}/block`],
    ['GET', '/api/users/%62locks'],
    ['GET', '/api/v1/users/blocks'],
    ['GET', '/api/clients/me/coach'],
    ['GET', '/api/v1/clients/me/coach%2Fpackages'],
    ['GET', '/api/v1/clients/me/coach/packages?x=/clients/me/coach'],
    ['GET', '/api/v1/v1/clients/me/coach'],
    ['OPTIONS', `/api/users/${COACH}/block`],
  ])('nothing behind it answers: %s %s', async (method, path) => {
    const res = await call(method, path);
    expect([403, 404]).toContain(res.status);
    expect(db.state.userBlock).toEqual([]);
  });

  it('after the block the lock still holds beside the four', async () => {
    await call('POST', `/api/users/${COACH}/block`);
    expect((await call('GET', '/api/v1/clients/me/coach/packages')).status).toBe(403);
    expect((await call('GET', '/api/v1/clients/me/coach')).status).toBe(200);
  });
});
