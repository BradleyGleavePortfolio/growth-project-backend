/**
 * CHECKIN-KEPT-BE, at the edge and without a database: what POST /check-ins takes for `ask`, which route answers
 * GET /check-ins/ask, what the daily save touches, and the one reader of a check-in that the live suite cannot
 * read as text (test/rls/check-in-kept-rls.spec.ts has the rest, end to end).
 */
import type { AddressInfo } from 'node:net';
import { type ExecutionContext, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AiApprovalService } from '../src/ai/gateway/ai-approval.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { CheckInsService } from '../src/check-ins/check-ins.service';
import { ClientCheckInsController } from '../src/check-ins/client-check-ins.controller';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { fakeOf } from './ai-egress/ai-egress.fakes';

describe('the routes', () => {
  const service = {
    upsertForClient: jest.fn(async () => ({ id: 'saved' })),
    getOneForClient: jest.fn(async () => ({ id: 'by id' })),
    askForClient: jest.fn(async () => ({ ask: null })),
  };
  let app: INestApplication;
  let base = '';
  beforeAll(async () => {
    const open = {
      canActivate: (context: ExecutionContext) => {
        context.switchToHttp().getRequest().user = { id: 'maya', role: 'student' };
        return true;
      },
    };
    const module = Test.createTestingModule({
      controllers: [ClientCheckInsController],
      providers: [{ provide: CheckInsService, useValue: service }],
    });
    for (const guard of [JwtAuthGuard, RolesGuard, ClientEntitlementGuard])
      module.overrideGuard(guard).useValue(open);
    app = (await module.compile()).createNestApplication({ logger: false });
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/check-ins`;
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(() => app.close());

  it('6. GET /check-ins/ask is a route of its own and never the check-in with the id "ask"', async () => {
    expect(await (await fetch(`${base}/ask`)).json()).toEqual({ ask: null });
    await fetch(`${base}/ask?message=m-1`);
    expect(service.askForClient.mock.calls).toEqual([
      ['maya', undefined],
      ['maya', 'm-1'],
    ]);
    expect(service.getOneForClient).not.toHaveBeenCalled();
    expect((await fetch(`${base}/ask?message=a&message=b`)).status).toBe(400);
  });

  const post = async (ask: unknown) => {
    const body = JSON.stringify({ date: '2027-01-08', ask });
    const headers = { 'content-type': 'application/json' };
    return (await fetch(base, { method: 'POST', headers, body })).status;
  };

  it('7. an answer reaches the rules as it was sent, so "3" is not turned into 3', async () => {
    const own = ['3', 3, false, null, '  x ', { a: 1 }].map((value, i) => ({ id: `q${i}`, value }));
    expect(await post({ id: 'm-1', own })).toBe(201);
    expect(service.upsertForClient.mock.calls).toEqual([
      ['maya', { date: '2027-01-08', ask: { id: 'm-1', own } }],
    ]);
  });

  it.each([
    ['no object', 'm-1'],
    ['a list', [{ id: 'm-1', own: [] }]],
    ['no id', { own: [] }],
    ['no answers', { id: 'm-1' }],
    ['answers that are no list', { id: 'm-1', own: { id: 'q1', value: 1 } }],
    ['an answer without a question', { id: 'm-1', own: [{ value: 1 }] }],
    ['an answer that is a text', { id: 'm-1', own: ['q1'] }],
    ['words of the phone', { id: 'm-1', own: [{ id: 'q1', value: 1, text: 'Mine' }] }],
    ['more than a coach can ask', { id: 'm-1', own: Array(11).fill({ id: 'q1', value: 1 }) }],
  ])('7. refuses %s', async (_what, ask) => {
    expect(await post(ask)).toBe(400);
    expect(service.upsertForClient).not.toHaveBeenCalled();
  });
});

it('12. pin: a save without ask is one write of the fields that came, and asks for no message', async () => {
  const upsert = jest.fn(async () => ({ id: 'c1', soreness: 0, reviewed_by_coach: true }));
  const findUnique = async () => ({ coach_id: 'kim' });
  const checkIn = { upsert, findMany: async () => [] };
  // No $transaction and no coachMessage here: asking for one of them would throw.
  const service = new CheckInsService(
    fakeOf({ user: { findUnique }, checkIn }),
    fakeOf({ emit: () => undefined }),
  );
  await service.upsertForClient('maya', { date: '2027-01-08', mood: 4 });
  const date = new Date('2027-01-08T00:00:00.000Z');
  const rest = { energy: null, sleep_hours: null, weight_kg: null, notes: null, soreness: 0 };
  expect(upsert.mock.calls).toEqual([
    [
      {
        where: { CheckIn_user_id_date_key: { user_id: 'maya', date } },
        create: { user_id: 'maya', coach_id: 'kim', date, mood: 4, ...rest },
        update: { mood: 4 },
      },
    ],
  ]);
});

it('14. pin: the reader that holds back a reply draft reads by name, own answers not among them', async () => {
  const findMany = jest.fn(async () => []);
  const service = new AiApprovalService(fakeOf({ checkIn: { findMany } }), fakeOf({}));
  const provenance = [{ source: 'check_in', ref: 'c1' }];
  const capability = 'draft.coach_message';
  const draft = { id: 'd1', capability, subject_user_id: 'maya', status: 'pending', provenance };
  await Reflect.get(service, 'unsharedCheckInDrafts').call(service, 'kim', [draft]);
  const [[query]] = findMany.mock.calls as unknown as [[{ select: object }]];
  expect(Object.keys(query.select).sort()).toEqual(
    ['energy', 'id', 'mood', 'notes', 'sleep_hours', 'user_id'].sort(),
  );
});
