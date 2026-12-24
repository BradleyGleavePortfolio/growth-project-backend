jest.mock('../src/checkout/dunning-v2/dunning-lockout.guard', () => jest.requireActual('../src/checkout/dunning-v2/lo-g1-dunning-lockout.guard'));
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

  it('reads the own coach, blocks the coach, sees the block, lifts it again', async () => {
    const coach = await call('GET', '/api/v1/clients/me/coach');
    expect(coach).toEqual({
      status: 200,
      body: { id: COACH, name: 'Kim Rivera', avatar_url: null },
    });
    const block = await call('POST', `/api/users/${COACH}/block`);
    expect(block).toMatchObject({ status: 201, body: { blockedUserId: COACH } });
    const list = await call('GET', '/api/users/blocks');
    expect(list).toMatchObject({
      status: 200,
      body: [{ blockedId: COACH, displayName: 'Kim Rivera' }],
    });
    expect(list.body).toHaveLength(1);
    const lift = await call('DELETE', `/api/users/${COACH}/block`);
    expect(lift).toEqual({ status: 200, body: { blockedUserId: COACH, unblocked: true } });
    expect((await call('GET', '/api/users/blocks')).body).toEqual([]);
  });

  it('the list and the unblock are the own ones: the block of another client is neither seen nor lifted', async () => {
    await call('POST', `/api/users/${COACH}/block`, PAID);
    expect((await call('GET', '/api/users/blocks')).body).toEqual([]);
    await call('DELETE', `/api/users/${COACH}/block`);
    expect(db.state.userBlock).toMatchObject([{ blocker_id: PAID, blocked_id: COACH }]);
  });

  it('the coach that is read is the own one, whatever the address asks for', async () => {
    const res = await call('GET', `/api/v1/clients/me/coach?coach_id=${OTHER}`);
    expect(res).toMatchObject({ status: 200, body: { id: COACH } });
  });

  // Each of these reaches a handler here (or, with an encoded slash, the block route itself): the lock
  // answers, and nothing is written.
  it.each([
    ['GET', '/api/v1/clients/me/coach/packages'],
    ['GET', '/api/v1/clients/me/coach/packages/p-1'],
    ['GET', '/api/v1/clients/me/coach/'],
    ['HEAD', '/api/v1/clients/me/coach'],
    ['HEAD', '/api/users/blocks'],
    ['GET', '/api/users/blocks/'],
    ['POST', '/api/users/me/block'],
    ['POST', '/api/users/blocks/block'],
    ['POST', `/api/users/${COACH}/block/`],
    ['POST', `/api/users/x%2F${COACH}/block`],
    ['POST', `/api/users/${COACH}%2Fblock/block`],
    ['POST', `/api/users/${COACH}%2f..%2f${OTHER}/block`],
    ['POST', `/api/users/${COACH}%0a/block`],
    ['POST', `/api/users/${COACH};x/block`],
    ['DELETE', `/api/users/${COACH}%20/block`],
    ['DELETE', `/api/users/${COACH}${COACH}/block`],
  ])('%s %s stays locked', async (method, path) => {
    const res = await call(method, path);
    expect(res.status).toBe(403);
    if (method !== 'HEAD') expect(res.body).toMatchObject({ code: 'LOCKED_DUNNING' });
    expect(db.state.userBlock).toEqual([]);
  });

  // Not mounted beside the two controllers above, or not mounted at all: the guard itself answers.
  it.each([
    ['GET', `/api/users/${COACH}/block`],
    ['PUT', `/api/users/${COACH}/block`],
    ['PATCH', `/api/users/${COACH}/block`],
    ['POST', '/api/users/blocks'],
    ['DELETE', '/api/users/blocks'],
    ['GET', `/api/users/blocks/${COACH}`],
    ['GET', '/api/users'],
    ['GET', `/api/users/${COACH}`],
    ['POST', `/api/users/${COACH}`],
    ['POST', `/api/users/${COACH}/blocks`],
    ['POST', `/api/users/${COACH}/block/all`],
    ['POST', `/api/users/${COACH}/${OTHER}/block`],
    ['POST', `/api/users/${COACH}/report`],
    ['POST', '/api/users//block'],
    ['POST', '/api/users/:id/block'],
    ['POST', `/api/admin/users/${COACH}/block`],
    ['POST', `/api/coach/users/${COACH}/block`],
    ['GET', '/api/users/me/preferences'],
    ['PATCH', '/api/users/me/name'],
    ['GET', '/api/users/me/circle-stats'],
    ['POST', '/api/v1/clients/me/coach'],
    ['PUT', '/api/v1/clients/me/coach'],
    ['GET', '/api/v1/clients/me'],
    ['GET', '/api/v1/clients'],
    ['GET', `/api/v1/clients/${PAID}/coach`],
    ['GET', '/api/v1/clients/me/coaches'],
    ['GET', '/api/v1/coach/clients'],
    ['GET', '/api/community/members'],
  ])('the guard keeps %s %s locked', async (method, path) => {
    const request = { method, path, user: { id: LOCKED } };
    const ctx: unknown = { switchToHttp: () => ({ getRequest: () => request }) };
    const guard = new DunningLockoutGuard(app.get(PrismaService));
    await expect(guard.canActivate(ctx as ExecutionContext)).rejects.toMatchObject({ status: 403 });
  });

  it('a client who is not locked is not touched: the same four, and the neighbour too', async () => {
    expect((await call('GET', '/api/v1/clients/me/coach', PAID)).status).toBe(200);
    expect((await call('GET', '/api/v1/clients/me/coach/packages', PAID)).status).toBe(200);
    expect((await call('POST', `/api/users/${COACH}/block`, PAID)).status).toBe(201);
    expect((await call('GET', '/api/users/blocks', PAID)).body).toHaveLength(1);
    expect((await call('DELETE', `/api/users/${COACH}/block`, PAID)).status).toBe(200);
  });
});
