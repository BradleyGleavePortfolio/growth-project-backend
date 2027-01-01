/**
 * The addresses of a meal built from a chain's menu, over real HTTP with the app's own input check: what the phone sends
 * is a key and its picks, never a sum; the header may carry the key. What is stored is proven on
 * a real database in test/rls/built-meals-rls.spec.ts.
 */
import 'reflect-metadata';
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import type { ClientAIContextService } from '../src/ai/client-ai-context.service';
import { BuiltMealsController } from '../src/log/built-meals.controller';
import { PICKS_MAX } from '../src/log/built-meals.dto';
import { BuiltMealsService } from '../src/log/built-meals.service';
import type { LogService } from '../src/log/log.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

const MEAL = { chain: 'chipotle', start: 'bowl', picks: [{ part: 'chicken', amount: 'double' }] };
const BODY = { ...MEAL, client_uuid: 'key-1', date: '2027-01-04', meal_type: 'lunch' };

describe('/me/foods/built', () => {
  let app: INestApplication;
  let base = '';
  const service = {
    add: jest.fn(async () => ({})),
    change: jest.fn(async () => ({})),
    one: jest.fn(async () => ({})),
    usuals: jest.fn(async () => ({ usuals: [] })),
  };
  const signedIn: CanActivate = {
    canActivate: (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = { id: 'person-1', role: req.headers['x-role'] ?? 'student' };
      return true;
    },
  };
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(`${base}/me/foods/built${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.status;
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [BuiltMealsController],
      providers: [{ provide: BuiltMealsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(signedIn)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('takes the picks, and the key from the body or else from the header', async () => {
    expect(await call('POST', '', BODY)).toBe(201);
    const { client_uuid, ...bare } = BODY;
    expect(await call('POST', '', bare, { 'idempotency-key': 'key-2' })).toBe(201);
    expect(service.add.mock.calls).toMatchObject([
      ['person-1', { ...MEAL, client_uuid }, expect.any(Function)],
      ['person-1', { ...MEAL, client_uuid: 'key-2' }, expect.any(Function)],
    ]);
    expect(await call('PUT', '/entries/line-1', { ...MEAL, usual: true })).toBe(200);
    expect(service.change.mock.calls).toMatchObject([['person-1', 'line-1', { usual: true }]]);
    expect(await call('GET', '/food-1')).toBe(200);
    expect(service.one).toHaveBeenCalledWith('person-1', 'food-1');
  });

  it.each([
    ['a sum from the phone', { kcal: 1 }],
    ['a sum inside a pick', { picks: [{ part: 'chicken', kcal: 1 }] }],
    ['an amount nobody offers', { picks: [{ part: 'chicken', amount: 'triple' }] }],
    ['a negative count', { count: -1 }],
    ['half a taco', { count: 0.5 }],
    ['no picks at all', { picks: undefined }],
    ['too many picks', { picks: Array(PICKS_MAX + 1).fill({ part: 'chicken' }) }],
    ['a day that is none', { date: 'today' }],
    ['a meal of the day that is none', { meal_type: 'brunch' }],
    ['an empty key', { client_uuid: '' }],
  ])('refuses %s with 400', async (_what, wrong) => {
    expect(await call('POST', '', { ...BODY, ...wrong })).toBe(400);
    expect(service.add).not.toHaveBeenCalled();
  });

  it('a coach keeps their own day here, as with every food; the role that logs no food is refused', async () => {
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '', BODY],
      ['PUT', '/entries/line-1', MEAL],
    ] as const)
      expect(await call(method, path, body, { 'x-role': 'sub_coach' })).toBe(403);
    expect(service.add).not.toHaveBeenCalled();
    expect(await call('POST', '', BODY, { 'x-role': 'coach' })).toBe(201);
  });

  it('a save without any key is refused before the database is asked', async () => {
    const real = new BuiltMealsService(
      stub<PrismaService>({}),
      stub<LogService>({}),
      stub<ClientAIContextService>({}),
    );
    const { client_uuid: _key, ...bare } = BODY;
    await expect(
      real.add('person-1', { ...bare, meal_type: 'lunch', picks: [{ part: 'chicken' }] }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
