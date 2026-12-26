/**
 * CF-BODY-J2-128 — a client can fix or remove a wrong weigh-in.
 * WEIGH-IN-FIX-BE — and move it to the day it belongs to.
 *
 * PATCH /weight/:id (weight_lbs, notes, date) and DELETE /weight/:id write with
 * `where: { id, user_id: <caller> }`, so a weigh-in that is not the caller's
 * answers 404 and is never read or changed. Each successful write busts the
 * AI context cache so Roman stops quoting the old number.
 *
 * Unit tests with a mocked Prisma (no database).
 */
import {
  BadRequestException,
  HttpStatus,
  NotFoundException,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { ClientAIContextService } from '../src/ai/client-ai-context.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { WeightController } from '../src/lo-w3-one-day-older/weight.controller';
import { UpdateWeightDto } from '../src/lo-w3-one-day-older/weight.dto';
import { WeightService } from '../src/lo-w3-one-day-older/weight.service';
import { makeUser } from './community/challenges/test-user.factory';

const CLIENT = 'client-a';
const ENTRY = 'weigh-in-1';
const ROW = {
  id: ENTRY,
  user_id: CLIENT,
  date: new Date('2026-10-07T00:00:00.000Z'),
  weight_lbs: 181.2,
  notes: null,
  logged_at: new Date('2026-10-07T08:00:00.000Z'),
};

async function makeService() {
  const prisma = {
    weightLog: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(ROW),
      create: jest.fn(),
    },
  };
  const ptm = { emit: jest.fn() };
  const aiContext = { invalidateForUser: jest.fn() };
  const moduleRef = await Test.createTestingModule({
    providers: [
      WeightService,
      { provide: PrismaService, useValue: prisma },
      { provide: PtmService, useValue: ptm },
      { provide: ClientAIContextService, useValue: aiContext },
    ],
  }).compile();
  return { prisma, ptm, aiContext, service: moduleRef.get(WeightService) };
}

describe('WeightService.updateWeight', () => {
  it('changes only the caller-owned weigh-in and returns the saved row', async () => {
    const { prisma, aiContext, ptm, service } = await makeService();
    await expect(service.updateWeight(CLIENT, ENTRY, { weight_lbs: 181.2 })).resolves.toEqual(ROW);
    expect(prisma.weightLog.updateMany).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: CLIENT },
      data: { weight_lbs: 181.2, notes: undefined },
    });
    expect(prisma.weightLog.findFirst).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: CLIENT },
    });
    expect(aiContext.invalidateForUser).toHaveBeenCalledWith(CLIENT);
    expect(prisma.weightLog.create).not.toHaveBeenCalled();
    expect(ptm.emit).not.toHaveBeenCalled();
  });

  it('clears the note when notes is null', async () => {
    const { prisma, service } = await makeService();
    await service.updateWeight(CLIENT, ENTRY, { notes: null });
    expect(prisma.weightLog.updateMany).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: CLIENT },
      data: { weight_lbs: undefined, notes: null },
    });
  });

  it("answers 404 for another person's or a missing weigh-in and changes nothing", async () => {
    const { prisma, aiContext, service } = await makeService();
    prisma.weightLog.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.updateWeight('client-b', ENTRY, { weight_lbs: 150 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.weightLog.updateMany).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: 'client-b' },
      data: { weight_lbs: 150, notes: undefined },
    });
    expect(prisma.weightLog.findFirst).not.toHaveBeenCalled();
    expect(aiContext.invalidateForUser).not.toHaveBeenCalled();
  });

  it('rejects an edit with nothing to change before touching the database', async () => {
    const { prisma, aiContext, service } = await makeService();
    await expect(service.updateWeight(CLIENT, ENTRY, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.weightLog.updateMany).not.toHaveBeenCalled();
    expect(aiContext.invalidateForUser).not.toHaveBeenCalled();
  });
});

describe('WeightService.deleteWeight', () => {
  it('deletes only the caller-owned weigh-in', async () => {
    const { prisma, aiContext, service } = await makeService();
    await expect(service.deleteWeight(CLIENT, ENTRY)).resolves.toBeUndefined();
    expect(prisma.weightLog.deleteMany).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: CLIENT },
    });
    expect(aiContext.invalidateForUser).toHaveBeenCalledWith(CLIENT);
  });

  it("answers 404 for another person's or a missing weigh-in", async () => {
    const { prisma, aiContext, service } = await makeService();
    prisma.weightLog.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.deleteWeight('client-b', ENTRY)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.weightLog.deleteMany).toHaveBeenCalledWith({
      where: { id: ENTRY, user_id: 'client-b' },
    });
    expect(aiContext.invalidateForUser).not.toHaveBeenCalled();
  });
});

describe('UpdateWeightDto under the global validation pipe', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: UpdateWeightDto });

  it('accepts a new weight, a new note, or a cleared note', async () => {
    await expect(validate({ weight_lbs: 181.2 })).resolves.toMatchObject({ weight_lbs: 181.2 });
    await expect(validate({ notes: 'After breakfast' })).resolves.toMatchObject({
      notes: 'After breakfast',
    });
    await expect(validate({ notes: null })).resolves.toMatchObject({ notes: null });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a weight under 40 lb', { weight_lbs: 20 }],
    ['a weight over 1,500 lb', { weight_lbs: 1800 }],
    ['a null weight', { weight_lbs: null }],
    ['a weight sent as text', { weight_lbs: '181' }],
    ['a note over 500 characters', { notes: 'x'.repeat(501) }],
    ['an owner change', { user_id: 'client-b' }],
  ])('rejects %s', async (_label, body) => {
    await expect(validate(body)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('WEIGH-IN-FIX-BE: a weigh-in moves to its day', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  /** One PATCH as the server runs it: the global pipe, then the service. */
  const patch = async (service: WeightService, body: unknown, who = CLIENT) =>
    service.updateWeight(
      who,
      ENTRY,
      await pipe.transform(body, { type: 'body', metatype: UpdateWeightDto }),
    );
  const refusal = (sent: Promise<unknown>): Promise<string> =>
    sent.then(
      () => 'accepted',
      (e: unknown) => {
        if (!(e instanceof BadRequestException)) throw e;
        return [Object(e.getResponse()).message].flat().join(' ');
      },
    );
  const at = (now: string) =>
    jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate'] });
  const DAY = 'date must be a day that exists, in the form YYYY-MM-DD';
  const FUTURE = 'A weigh-in cannot lie in the future.';
  const TOO_OLD = 'A weigh-in cannot be older than ten years.';

  beforeEach(() => at('2026-10-07T12:00:00.000Z'));
  afterEach(() => jest.useRealTimers());

  it('point 1: date alone, or with the number and the note, is saved as that day', async () => {
    const { prisma, service } = await makeService();
    await expect(patch(service, { date: '2026-10-06' })).resolves.toEqual(ROW);
    await patch(service, { date: '2024-02-29', weight_lbs: 186.4, notes: null });
    expect(prisma.weightLog.updateMany.mock.calls.map(([call]) => call)).toEqual([
      {
        where: { id: ENTRY, user_id: CLIENT },
        data: { date: new Date('2026-10-06T00:00:00.000Z') },
      },
      {
        where: { id: ENTRY, user_id: CLIENT },
        data: { date: new Date('2024-02-29T00:00:00.000Z'), weight_lbs: 186.4, notes: null },
      },
    ]);
  });

  it.each<[string, unknown]>([
    ['an hour', '2026-10-06T23:30:00.000Z'],
    ['another form', '10/06/2026'],
    ['no dashes', '20261006'],
    ['one digit', '2026-10-6'],
    ['a space', '2026-10-06 '],
    ['February 29 of a year without it', '2026-02-29'],
    ['a thirteenth month', '2026-13-01'],
    ['a day zero', '2026-10-00'],
    ['nothing in it', ''],
    ['null', null],
    ['a number', 1791244800000],
    ['a list', ['2026-10-06']],
  ])('point 1: a date with %s is a 400 and nothing is written', async (_label, date) => {
    const { prisma, service } = await makeService();
    await expect(refusal(patch(service, { date }))).resolves.toContain(DAY);
    expect(prisma.weightLog.updateMany).not.toHaveBeenCalled();
  });

  it('point 1: an empty change is a 400 that names all three', async () => {
    const { service } = await makeService();
    await expect(refusal(patch(service, {}))).resolves.toBe(
      'Send weight_lbs, date or notes to change a weigh-in.',
    );
  });

  // At 09:59Z it is 23:59 of the same day at UTC+14; a minute later a new day began there.
  it.each([
    ['2026-10-07T09:59:59.999Z', '2026-10-07', 'accepted'],
    ['2026-10-07T09:59:59.999Z', '2026-10-08', FUTURE],
    ['2026-10-07T10:00:00.000Z', '2026-10-08', 'accepted'],
    ['2026-10-07T10:00:00.000Z', '2026-10-09', FUTURE],
    ['2026-10-07T23:59:59.999Z', '2026-10-08', 'accepted'],
    ['2026-12-31T12:00:00.000Z', '2027-01-01', 'accepted'],
    ['2026-10-07T12:00:00.000Z', '9999-12-31', FUTURE],
    // 3650 days before October 7, 2026 is October 9, 2016.
    ['2026-10-07T12:00:00.000Z', '2016-10-09', 'accepted'],
    ['2026-10-07T12:00:00.000Z', '2016-10-08', TOO_OLD],
    ['2026-10-07T12:00:00.000Z', '1900-01-01', TOO_OLD],
  ])('point 2: at %s the day %s is: %s', async (now, date, answer) => {
    at(now);
    const { prisma, aiContext, service } = await makeService();
    await expect(refusal(patch(service, { date, weight_lbs: 186.4 }))).resolves.toBe(answer);
    const writes = answer === 'accepted' ? 1 : 0;
    expect(prisma.weightLog.updateMany).toHaveBeenCalledTimes(writes);
    expect(aiContext.invalidateForUser).toHaveBeenCalledTimes(writes);
  });

  it('point 2: POST takes any day, as before', async () => {
    const { prisma, service } = await makeService();
    prisma.weightLog.findFirst.mockResolvedValue(null);
    await service.logWeight(CLIENT, { weight_lbs: 180, date: '2030-01-01' });
    await service.logWeight(CLIENT, { weight_lbs: 180, date: '2001-01-01' });
    expect(prisma.weightLog.create).toHaveBeenCalledTimes(2);
  });

  it("point 4: another client's, a removed and a made-up weigh-in answer the same 404", async () => {
    const { prisma, aiContext, service } = await makeService();
    prisma.weightLog.updateMany.mockResolvedValue({ count: 0 });
    await expect(patch(service, { date: '2026-10-06' }, 'client-b')).rejects.toThrow(
      new NotFoundException('Weigh-in not found.'),
    );
    expect(aiContext.invalidateForUser).not.toHaveBeenCalled();
  });

  it('point 4: a weigh-in removed while it is corrected is a 404, never an empty answer', async () => {
    const { prisma, service } = await makeService();
    prisma.weightLog.findFirst.mockResolvedValue(null);
    await expect(patch(service, { date: '2026-10-06' })).rejects.toThrow(
      new NotFoundException('Weigh-in not found.'),
    );
  });

  it('points 6 and 7: a move sends no signal and clears the memory of the assistant once', async () => {
    const { aiContext, ptm, service } = await makeService();
    await patch(service, { date: '2026-10-06' });
    expect(ptm.emit).not.toHaveBeenCalled();
    expect(aiContext.invalidateForUser.mock.calls).toEqual([[CLIENT]]);
  });

  it('point 8: a change without a date leaves the day alone and answers as before', async () => {
    const { prisma, service } = await makeService();
    await expect(patch(service, { weight_lbs: 181.2 })).resolves.toEqual(ROW);
    expect(prisma.weightLog.updateMany.mock.calls[0][0].data.date).toBeUndefined();
  });
});

describe('WeightController edit and delete routes', () => {
  it('are PATCH /weight/:id and DELETE /weight/:id (204) behind the client guards', () => {
    const proto = WeightController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, WeightController)).toBe('weight');
    expect(Reflect.getMetadata(METHOD_METADATA, proto.updateWeight)).toBe(RequestMethod.PATCH);
    expect(Reflect.getMetadata(PATH_METADATA, proto.updateWeight)).toBe(':id');
    expect(Reflect.getMetadata(METHOD_METADATA, proto.deleteWeight)).toBe(RequestMethod.DELETE);
    expect(Reflect.getMetadata(PATH_METADATA, proto.deleteWeight)).toBe(':id');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.deleteWeight)).toBe(HttpStatus.NO_CONTENT);
    expect(Reflect.getMetadata(GUARDS_METADATA, WeightController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, WeightController)).toEqual(['student']);
    // No per-route override of the class-level student gate.
    expect(Reflect.getMetadata(ROLES_KEY, proto.updateWeight)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, proto.deleteWeight)).toBeUndefined();
  });

  it('pass the signed-in user id, never an id from the request body', async () => {
    const weightService = {
      updateWeight: jest.fn().mockResolvedValue(ROW),
      deleteWeight: jest.fn().mockResolvedValue(undefined),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [WeightController],
      providers: [{ provide: WeightService, useValue: weightService }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const controller = moduleRef.get(WeightController);
    const req = { user: makeUser({ id: CLIENT, role: 'student' }) };

    await expect(controller.updateWeight(req, ENTRY, { weight_lbs: 181.2 })).resolves.toEqual(ROW);
    expect(weightService.updateWeight).toHaveBeenCalledWith(CLIENT, ENTRY, { weight_lbs: 181.2 });
    await expect(controller.deleteWeight(req, ENTRY)).resolves.toBeUndefined();
    expect(weightService.deleteWeight).toHaveBeenCalledWith(CLIENT, ENTRY);
  });
});
