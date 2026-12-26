import { ValidationPipe } from '@nestjs/common';
import { UpdateWeightDto } from '../src/weight/weight.dto';
import { WeightService } from '../src/weight/weight.service';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const send = async (date: unknown) => {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const service: any = new WeightService(
    { weightLog: { updateMany, findFirst: async () => ({ id: 'x' }) } } as any,
    { emit: jest.fn() } as any,
    { invalidateForUser: jest.fn() } as any,
  );
  try {
    await service.updateWeight('a', 'x', await pipe.transform({ date }, { type: 'body', metatype: UpdateWeightDto }));
    return updateMany.mock.calls[0][0].data.date.toISOString();
  } catch (e: any) {
    return [e.getStatus(), e.getResponse().message].flat().join(' ');
  }
};
afterEach(() => jest.useRealTimers());
it.each([
  // 10:30 PM on October 7 in Honolulu; 0:10 AM on October 8 in Kiritimati.
  ['Honolulu today', '2026-10-08T08:30:00Z', '2026-10-07', '2026-10-07T00:00:00.000Z'],
  ['Honolulu tomorrow', '2026-10-08T08:30:00Z', '2026-10-08', '2026-10-08T00:00:00.000Z'],
  ['Kiritimati today', '2026-10-07T10:10:00Z', '2026-10-08', '2026-10-08T00:00:00.000Z'],
  ['Kiritimati yesterday', '2026-10-07T10:10:00Z', '2026-10-07', '2026-10-07T00:00:00.000Z'],
  ['Kiritimati tomorrow', '2026-10-07T10:10:00Z', '2026-10-09', '400 A weigh-in cannot lie in the future.'],
])('%s', async (_l, now, date, answer) => {
  jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate'] });
  expect(await send(date)).toBe(answer);
});
const bad: unknown[] = [
  '2026-02-29', '1900-02-29', '2026-10-06T00:10', '2026-10-06T00:10:00+14:00', '2026-10-06 00:10', '2026-W40-2', '2026-279',
  '+002026-10-06', '2026-10-06\n', ' 2026-10-06', '\u0662\u0660\u0662\u0666-10-06', true, {}, { toString: 1 }, [], NaN,
];
it.each(bad.map((date) => [date]))('refused with 400: %p', async (date) => {
  expect(await send(date)).toMatch(/^400 date must be a day that exists/);
});
