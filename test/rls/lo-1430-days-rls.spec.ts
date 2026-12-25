// @ts-nocheck
// LO lens, throwaway: never merged. The day and the hour against a clock read minute by minute, not against the same arithmetic.
import { zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { localDate, planByHand, planPiece, plannedMoment } from '../../src/packages/drip-fire-at';

const cache = new Map();
const wall = (ms: number, zone: string) => {
  if (!cache.has(zone))
    cache.set(zone, new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  return cache.get(zone).format(new Date(ms)); // '2027-03-14 03:30'
};
const plus = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** The first minute at which the wall reads `date at` or later, found by walking; every minute that reads it exactly. */
const walk = (date: string, at: string, zone: string) => {
  const from = Date.parse(`${date}T00:00:00Z`) - 15 * 3_600_000;
  const want = `${date} ${at}`;
  let first = 0;
  const exact: number[] = [];
  for (let ms = from; ms < from + 52 * 3_600_000; ms += 60_000) {
    const w = wall(ms, zone);
    if (!first && w >= want) first = ms;
    if (w === want) exact.push(ms);
    if (w > want && ms > first + 2 * 3_600_000) break;
  }
  return { first, exact };
};
const ZONES = ['America/New_York', 'America/Los_Angeles', 'Pacific/Honolulu', 'America/Phoenix'];
const HOURS = ['00:00', '01:30', '02:30', '05:00', '09:00', '18:30', '23:59'];
const BUYS = ['23:00:00', '03:00:00', '08:59:00', '23:59:50'];
const text = (payload: object, cadence_kind = 'relative_to_purchase', asset_type = 'auto_message') => ({ asset_type, cadence_kind, cadence_payload: payload });

it('2 every purchase, hour, zone and day around both changes of the clocks', () => {
  const memo = new Map();
  const wrong: string[] = [];
  let n = 0;
  for (const zone of ZONES)
    for (const day of ['2027-03-12', '2027-03-13', '2027-03-14', '2027-11-05', '2027-11-06', '2027-11-07', '2027-01-04'])
      for (const buy of BUYS) {
        const [h, m, s] = buy.split(':').map(Number);
        const [y, mo, d] = day.split('-').map(Number);
        const bought = new Date(zonedWallTimeToUtc(y, mo, d, h, m, zone).getTime() + s * 1000 + 900 * (s ? 1 : 0));
        const day1 = wall(bought.getTime(), zone).slice(0, 10);
        for (const at of HOURS)
          for (const offset_days of [0, 1, 2, 3]) {
            n += 1;
            const on = plus(day1, offset_days);
            const key = `${zone} ${on} ${at}`;
            if (!memo.has(key)) memo.set(key, walk(on, at, zone));
            const { first, exact } = memo.get(key);
            const got = planPiece(text({ offset_days, at }), bought, new Date(bought.getTime() + 400), zone);
            const ok =
              got.plan.on === on && got.plan.day1 === day1 &&
              (exact.length
                ? exact.concat(bought.getTime()).includes(got.fire_at.getTime()) && got.fire_at >= bought && (got.fire_at.getTime() === bought.getTime()) === (Math.max(...exact) <= bought.getTime() || exact.every((e) => e <= bought.getTime()))
                : got.fire_at.getTime() >= Math.max(first, bought.getTime()) && got.fire_at.getTime() <= Math.max(first + 3_600_000, bought.getTime()));
            // Never held back or moved by its own gate in the same zone.
            const gate = plannedMoment({ at, plan: got.plan }, zone) > got.fire_at;
            if (!ok || gate) wrong.push(`${key} bought ${day} ${buy}: ${wall(got.fire_at.getTime(), zone)} gate ${gate}`);
          }
      }
  process.stdout.write(`LO P1 ${n} combinations, wrong: ${wrong.length}\n${wrong.slice(0, 20).join('\n')}\n`);
  expect(wrong).toEqual([]);
});

it('2 workouts and plans at 0:00 of their day; a date that is over', () => {
  for (const zone of ZONES) {
    const bought = zonedWallTimeToUtc(2027, 3, 12, 23, 0, zone);
    for (const offset_days of [1, 2, 3]) {
      const got = planPiece(text({ offset_days }, 'relative_to_purchase', 'workout_plan'), bought, bought, zone);
      expect([wall(got.fire_at.getTime(), zone), got.plan]).toEqual([`${plus('2027-03-12', offset_days)} 00:00`, undefined]);
    }
    const release_at = zonedWallTimeToUtc(2027, 3, 12, 9, 0, 'America/New_York').toISOString();
    expect(wall(planPiece(text({ release_at, at: '23:30' }, 'fixed_calendar'), bought, bought, zone).fire_at.getTime(), zone)).toBe('2027-03-12 23:30');
    expect(planPiece(text({ release_at }, 'fixed_calendar'), new Date(bought.getTime() + 3_600_000), bought, zone)).toBeNull();
  }
});

it('5 the day picked by hand: which moment of the coach names which day at the client', () => {
  const zones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];
  const table: string[] = [];
  for (const coach of zones)
    for (const [how, hour] of [['midnight (store build)', 0], ['nine (#1273)', 9]] as const) {
      const picked = zonedWallTimeToUtc(2027, 1, 15, hour, 0, coach);
      const now = zonedWallTimeToUtc(2027, 1, 12, 10, 0, coach);
      const days = zones.map((z) => planByHand(text({ offset_days: 2 }), picked, new Date('2027-01-04T12:00:00Z'), now, z).cadence_payload.plan.on);
      table.push(`LO P3 coach ${coach} ${how}: ${days.map((d, i) => `${zones[i].split('/')[1]} ${d.slice(5)}`).join(', ')}`);
    }
  process.stdout.write(table.join('\n') + '\n');
});
