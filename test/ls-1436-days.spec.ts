// @ts-nocheck
/** LS lens, round 1 of growth-project-backend#1436: the day, held against a calendar of its own. Never merge. */
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { UpdateWeightDto } from '../src/weight/weight.dto';
import { WeightService } from '../src/weight/weight.service';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
jest.setTimeout(240_000);
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const p2 = (n: number) => String(n).padStart(2, '0');
const days = (y: number, m: number) =>
  m === 2 ? ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
const service = () => {
  const updateMany = jest.fn(async () => ({ count: 1 }));
  const svc = new WeightService(
    { weightLog: { updateMany, findFirst: async () => ({ id: 'x' }) } } as Any,
    { emit: jest.fn() } as Any,
    { invalidateForUser: jest.fn() } as Any,
  );
  return { svc, updateMany };
};
const at = (iso: number | string) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
afterEach(() => jest.useRealTimers());

it('LS: of 18,000 written days exactly those that exist pass the form', async () => {
  let taken = 0;
  for (const y of [1900, 2000, 2016, 2017, 2020, 2023, 2024, 2025, 2026, 2027, 2028, 2100])
    for (let m = 0; m <= 14; m++)
      for (let d = 0; d <= 40; d++) {
        const date = `${y}-${p2(m)}-${p2(d)}`;
        const ok = await pipe.transform({ date }, { type: 'body', metatype: UpdateWeightDto }).then(() => true, () => false);
        const real = m >= 1 && m <= 12 && d >= 1 && d <= days(y, m);
        if (ok !== real) throw new Error(`${date}: taken ${ok}, real ${real}`);
        if (ok) taken++;
      }
  console.log('DAYS taken', taken);
  expect(taken).toBe(12 * 365 + 5); // 2000, 2016, 2020, 2024 and 2028 are leap years
});

it('LS: at every hour of 14 months each place on earth can name its own today, and nobody a day that is nowhere yet', async () => {
  const zones = ['Pacific/Honolulu', 'Pacific/Pago_Pago', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Kiritimati'];
  const local = zones.map((timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  const { svc, updateMany } = service();
  const start = Date.UTC(2027, 11, 1, 0, 30);
  at(start);
  for (let h = 0; h < 24 * 425; h += 1) {
    const now = start + h * 3_600_000;
    jest.setSystemTime(now);
    const todays = local.map((f) => f.format(new Date(now)));
    for (const date of new Set(todays)) await svc.updateWeight('u', 'x', { date });
    const ahead = new Date(Date.parse(todays[7]) + 86_400_000).toISOString().slice(0, 10);
    await expect(svc.updateWeight('u', 'x', { date: ahead })).rejects.toBeInstanceOf(BadRequestException);
    for (const [call] of updateMany.mock.calls as Any[])
      if (!todays.includes(call.data.date.toISOString().slice(0, 10))) throw new Error('stored another day');
    updateMany.mockClear();
  }
});
