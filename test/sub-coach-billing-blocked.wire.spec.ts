/**
 * SUBCOACH-403-CODE-BE (LS-1085-3 C1): an active sub-coach's money 403 must carry
 * `code: 'sub_coach_billing_blocked'` on the wire.
 *
 * The phone tells "money is handled by your head coach" apart from a failure with
 * isSubCoachBillingBlocked (phone src/lib/coachSetup/errors.ts), which reads the
 * body's `code`. NoActiveSubCoachGuard used to throw only `kind`, and the global
 * HttpExceptionFilter keeps only its envelope (statusCode, code, message, error,
 * timestamp, path, request_id), so `kind` never reached the phone.
 *
 * This suite boots a real Nest HTTP app with the REAL NoActiveSubCoachGuard, the
 * REAL CoachGuard / CoachOrOwnerGuard / CoachPaymentActionsFeatureGuard, the REAL
 * RolesGuard as a global guard, the REAL HttpExceptionFilter and
 * ThrottlerExceptionFilter (registered as main.ts does), the production
 * ValidationPipe, the `api` prefix and the RequestIdMiddleware. Only JwtAuthGuard
 * is replaced by a header-driven identity stub, Prisma by an in-memory
 * TeamSubCoachAssignment count, and each service by a spy, so "nothing ran" means
 * the spy was never called.
 */
import 'reflect-metadata';
import * as http from 'http';
import type { NextFunction, Request, Response } from 'express';
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  INestApplication,
  Injectable,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { NoActiveSubCoachGuard } from '../src/common/guards/no-active-sub-coach.guard';
import { CoachConnectController } from '../src/coach-connect/coach-connect.controller';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { CoachMoneyController } from '../src/coach-money/coach-money.controller';
import { CoachMoneyService } from '../src/coach-money/coach-money.service';
import {
  CoachClientPaymentsController,
  CoachSaleRefundController,
} from '../src/checkout/coach-client-payments.controller';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { CoachPackagesController } from '../src/packages/packages.controller';
import { PackagesService } from '../src/packages/packages.service';
import { ThrottlerExceptionFilter } from '../src/filters/throttler-exception.filter';
import { RequestIdMiddleware } from '../src/observability/request-id.middleware';
import { PrismaService } from '../src/prisma.service';

const CODE = 'sub_coach_billing_blocked';
const MESSAGE = 'Sub-coaches cannot access billing or financial surfaces.';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Every key HttpExceptionFilter may send (src/filters/error-details.ts ENVELOPE_KEYS). */
const ENVELOPE_KEYS = ['statusCode', 'code', 'message', 'error', 'timestamp', 'path', 'request_id'];

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const PURCHASE_ID = '22222222-2222-4222-8222-222222222222';
const PACKAGE_ID = '44444444-4444-4444-8444-444444444444';

type Person = { id: string; role: 'coach' | 'owner' | 'student' };
const PEOPLE: Record<string, Person> = {
  sub: { id: 'sub-coach-1', role: 'coach' },
  head: { id: 'head-coach-1', role: 'coach' },
  former: { id: 'former-sub-1', role: 'coach' },
  owner: { id: 'owner-1', role: 'owner' },
  client: { id: 'client-1', role: 'student' },
};

type Assignment = { sub_coach_id: string; head_coach_id: string; archived_at: Date | null };
const ASSIGNMENTS: Assignment[] = [
  // The active sub-coach on the head coach's team.
  { sub_coach_id: 'sub-coach-1', head_coach_id: 'head-coach-1', archived_at: null },
  // A coach who left the team: the row is archived, so not a sub-coach now.
  {
    sub_coach_id: 'former-sub-1',
    head_coach_id: 'head-coach-1',
    archived_at: new Date('2026-01-01T00:00:00.000Z'),
  },
  // An owner with an open row still passes (owner bypass, before any read).
  { sub_coach_id: 'owner-1', head_coach_id: 'head-coach-1', archived_at: null },
];

const count = jest.fn(async (args: { where: { sub_coach_id?: string; archived_at?: null } }) => {
  const { where } = args;
  return ASSIGNMENTS.filter(
    (a) =>
      (where.sub_coach_id === undefined || a.sub_coach_id === where.sub_coach_id) &&
      (!('archived_at' in where) || a.archived_at === where.archived_at),
  ).length;
});
const prisma = { teamSubCoachAssignment: { count } };

function asPrisma(value: unknown): PrismaService {
  return value as PrismaService;
}

/** Stands in for JwtAuthGuard: the `x-test-user` header picks the identity. */
@Injectable()
class HeaderIdentityGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const who = req.headers['x-test-user'];
    req.user = typeof who === 'string' ? PEOPLE[who] : undefined;
    return true;
  }
}

const getStatus = jest.fn(async () => ({ state: 'active' }));
const getPayouts = jest.fn(async () => ({ items: [] }));
const getAttention = jest.fn(async () => ({ items: [] }));
const list = jest.fn(async () => []);
const refundSale = jest.fn(async () => ({ ok: true }));
const listSubscribers = jest.fn(async () => ({ subscribers: [] }));
const spies = [getStatus, getPayouts, getAttention, list, refundSale, listSubscribers];

interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

type Route = { name: string; method: 'GET' | 'POST'; path: string; body?: unknown; spy: jest.Mock };
const CONNECT_STATUS: Route = {
  name: 'GET /coach/connect/status',
  method: 'GET',
  path: '/api/coach/connect/status',
  spy: getStatus,
};
const SUBSCRIBERS: Route = {
  name: 'GET /v1/coach/packages/:id/subscribers',
  method: 'GET',
  path: `/api/v1/coach/packages/${PACKAGE_ID}/subscribers`,
  spy: listSubscribers,
};
const OTHER_MONEY_ROUTES: Route[] = [
  SUBSCRIBERS,
  {
    name: 'GET /v1/coach/money/attention',
    method: 'GET',
    path: '/api/v1/coach/money/attention',
    spy: getAttention,
  },
  {
    name: 'GET /v1/coach/clients/:clientId/payments',
    method: 'GET',
    path: `/api/v1/coach/clients/${CLIENT_ID}/payments`,
    spy: list,
  },
  {
    name: 'POST /v1/coach/purchases/:purchaseId/refund',
    method: 'POST',
    path: `/api/v1/coach/purchases/${PURCHASE_ID}/refund`,
    body: { idempotency_key: '33333333-3333-4333-8333-333333333333', amount_cents: 500 },
    spy: refundSale,
  },
];

function ctxFor(user: Person | undefined): ExecutionContext {
  const req = { user };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

describe('SUBCOACH-403-CODE-BE: the sub-coach money 403 carries its code on the wire', () => {
  let app: INestApplication;
  let baseUrl: string;
  const flagBefore = process.env.FEATURE_COACH_PAYMENT_ACTIONS;

  beforeAll(async () => {
    process.env.FEATURE_COACH_PAYMENT_ACTIONS = 'true';
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CoachConnectController,
        CoachMoneyController,
        CoachClientPaymentsController,
        CoachSaleRefundController,
        CoachPackagesController,
      ],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: CoachConnectService, useValue: { getStatus, getPayouts } },
        { provide: CoachMoneyService, useValue: { getAttention } },
        { provide: CoachClientPaymentsService, useValue: { list, refundSale } },
        {
          provide: PackagesService,
          useValue: { listSubscribers, resolveEffectiveCoachId: async (id: string) => id },
        },
        // Production registers JwtAuthGuard, then (among others) RolesGuard as
        // global guards (app.module.ts APP_GUARD); mirror that order.
        { provide: APP_GUARD, useClass: HeaderIdentityGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderIdentityGuard)
      .compile();

    app = moduleRef.createNestApplication();
    const requestId = new RequestIdMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) => requestId.use(req, res, next));
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    // Exactly as main.ts registers them.
    app.useGlobalFilters(new HttpExceptionFilter(), new ThrottlerExceptionFilter());
    app.setGlobalPrefix('api');
    await app.init();
    await app.listen(0);
    const addr = app.getHttpServer().address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (flagBefore === undefined) delete process.env.FEATURE_COACH_PAYMENT_ACTIONS;
    else process.env.FEATURE_COACH_PAYMENT_ACTIONS = flagBefore;
  });

  beforeEach(() => {
    count.mockClear();
    for (const spy of spies) spy.mockClear();
  });

  function call(who: keyof typeof PEOPLE, route: Route): Promise<HttpResult> {
    const payload = route.body === undefined ? '' : JSON.stringify(route.body);
    const headers: Record<string, string | number> = {
      'x-test-user': who,
      'x-request-id': `wire-${who}-1`,
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}${route.path}`,
        { method: route.method, headers },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : {} }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload || undefined);
    });
  }

  function expectCodedBlock(res: HttpResult, route: Route): void {
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      statusCode: 403,
      code: CODE,
      message: MESSAGE,
      error: 'Forbidden',
      timestamp: expect.stringMatching(ISO),
      path: route.path,
      request_id: 'wire-sub-1',
    });
    expect(route.spy).not.toHaveBeenCalled();
  }

  // w1
  it('w1: an active sub-coach on GET /coach/connect/status gets 403 with code sub_coach_billing_blocked', async () => {
    const res = await call('sub', CONNECT_STATUS);
    expectCodedBlock(res, CONNECT_STATUS);
    expect(count).toHaveBeenCalledWith({
      where: { sub_coach_id: 'sub-coach-1', archived_at: null },
    });
  });

  // w2
  it.each(OTHER_MONEY_ROUTES)(
    'w2: an active sub-coach on $name gets the same coded 403',
    async (route) => {
      const res = await call('sub', route);
      expectCodedBlock(res, route);
    },
  );

  // w3
  it.each([CONNECT_STATUS, ...OTHER_MONEY_ROUTES])(
    'w3: a head coach still passes the guard on $name',
    async (route) => {
      const res = await call('head', route);
      expect(res.status).toBe(200);
      expect(route.spy).toHaveBeenCalledTimes(1);
      expect(count).toHaveBeenCalledWith({
        where: { sub_coach_id: 'head-coach-1', archived_at: null },
      });
    },
  );

  it.each([CONNECT_STATUS, ...OTHER_MONEY_ROUTES])(
    'w3: an owner still passes the guard on $name, with no assignment read',
    async (route) => {
      const res = await call('owner', route);
      expect(res.status).toBe(200);
      expect(route.spy).toHaveBeenCalledTimes(1);
      expect(count).not.toHaveBeenCalled();
    },
  );

  it.each([CONNECT_STATUS, SUBSCRIBERS])(
    'w3: a client is still refused before the guard on $name, with the same uncoded 403 as today',
    async (route) => {
      const res = await call('client', route);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        statusCode: 403,
        message: 'Insufficient role',
        error: 'Forbidden',
        timestamp: expect.stringMatching(ISO),
        path: route.path,
        request_id: 'wire-client-1',
      });
      expect(route.spy).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
    },
  );

  it('w3: the guard itself lets a head coach, an owner and a client through, as today', async () => {
    const guard = new NoActiveSubCoachGuard(asPrisma(prisma));
    await expect(guard.canActivate(ctxFor(PEOPLE.head))).resolves.toBe(true);
    await expect(guard.canActivate(ctxFor(PEOPLE.owner))).resolves.toBe(true);
    await expect(guard.canActivate(ctxFor(PEOPLE.client))).resolves.toBe(true);
    // Only the coach is looked up; the owner and the client return before any read.
    expect(count).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith({
      where: { sub_coach_id: 'head-coach-1', archived_at: null },
    });
    // No identity is still a plain refusal, not the money code.
    await expect(guard.canActivate(ctxFor(undefined))).resolves.toBe(false);
  });

  // w4
  it.each([CONNECT_STATUS, ...OTHER_MONEY_ROUTES])(
    'w4: a coach whose assignment is archived is not a sub-coach on $name',
    async (route) => {
      const res = await call('former', route);
      expect(res.status).toBe(200);
      expect(res.body.code).toBeUndefined();
      expect(route.spy).toHaveBeenCalledTimes(1);
    },
  );

  it('w4: the guard lets a coach with only an archived assignment through', async () => {
    const guard = new NoActiveSubCoachGuard(asPrisma(prisma));
    await expect(guard.canActivate(ctxFor(PEOPLE.former))).resolves.toBe(true);
    expect(count).toHaveBeenCalledWith({
      where: { sub_coach_id: 'former-sub-1', archived_at: null },
    });
  });

  // w5
  it.each([CONNECT_STATUS, ...OTHER_MONEY_ROUTES])(
    'w5: the sub-coach 403 on $name keeps the filter envelope: no kind, no details',
    async (route) => {
      const res = await call('sub', route);
      expect(res.status).toBe(403);
      for (const key of Object.keys(res.body)) expect(ENVELOPE_KEYS).toContain(key);
      expect(res.body).not.toHaveProperty('kind');
      expect(res.body.message).toBe(MESSAGE);
      expect(res.body.error).toBe('Forbidden');
      expect(res.body.statusCode).toBe(403);
    },
  );

  // w6
  it("w6: the guard's ForbiddenException body has code sub_coach_billing_blocked, kind and message unchanged", async () => {
    const guard = new NoActiveSubCoachGuard(asPrisma(prisma));
    let thrown: unknown;
    try {
      await guard.canActivate(ctxFor(PEOPLE.sub));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ForbiddenException);
    expect((thrown as HttpException).getStatus()).toBe(403);
    expect((thrown as HttpException).getResponse()).toEqual({
      kind: CODE,
      code: CODE,
      message: MESSAGE,
    });
  });
});
