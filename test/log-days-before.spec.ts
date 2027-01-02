/**
 * FOOD-DAYS: GET /log/daily?date=D&days=7 is the day D and, in `before`, the food entries of the six days before it, so the
 * phone's Food page reads a week in one answer. The same rule of who may read: the caller's own entries and nobody else's.
 */
import { LogController } from '../src/log/log.controller';
import { LogService } from '../src/log/log.service';
import type { AuthedRequest } from '../src/auth/auth-request';

type Row = { id: string; user_id: string; date: Date; logged_at: Date };
type Where = { user_id: string; date: Date | { gte: Date; lt: Date } };
const stub = <T>(value: unknown): T => value as T;
const food = { id: 'food-1', name: 'Oats', calories: 300, protein_g: 10, carbs_g: 50, fat_g: 5 };
const row = (id: string, user_id: string, day: string, at = '08:00'): Row =>
  ({ id, user_id, date: new Date(day), logged_at: new Date(`${day}T${at}:00Z`) });
const ROWS = [
  row('a-day', 'a', '2026-03-09'), row('a-1-late', 'a', '2026-03-08', '19:00'), row('a-1', 'a', '2026-03-08'),
  row('a-6', 'a', '2026-03-03'), row('a-7', 'a', '2026-03-02'), row('a-next', 'a', '2026-03-10'), row('b-1', 'b', '2026-03-08'),
];

function setup(photos?: { withPhotos: jest.Mock }) {
  const findMany = jest.fn(async ({ where: { user_id, date } }: { where: Where }) => ROWS
    .filter((r) => r.user_id === user_id && (date instanceof Date ? r.date.getTime() === date.getTime() : r.date >= date.gte && r.date < date.lt))
    .sort((x, y) => x.logged_at.getTime() - y.logged_at.getTime())
    .map((r) => ({ ...r, quantity_multiplier: 1, food_item: food })));
  const prisma = { loggedFoodEntry: { findMany }, userProfile: { findUnique: async () => null }, macroTarget: { findFirst: async () => null } };
  const service = new LogService(stub(prisma), stub({}), stub({}), stub({}), stub({}), stub(photos));
  const read = (user: string, date: string, days?: string) =>
    new LogController(service).getDaily(stub<AuthedRequest>({ user: { id: user } }), date, days);
  return { read, findMany };
}
const ids = (days: Array<{ date: string; entries: Array<{ id: string }> }> | undefined) =>
  days?.map((d) => [d.date, d.entries.map((e) => e.id)]);

it('seven days in one answer: the day as before, then the six days before it, newest first, an empty day as empty', async () => {
  const { read, findMany } = setup();
  const day = await read('a', '2026-03-09', '7');
  expect(day.entries.map((e) => e.id)).toEqual(['a-day']);
  expect(day.total_calories).toBe(300);
  expect(ids(day.before)).toEqual([
    ['2026-03-08', ['a-1', 'a-1-late']], ['2026-03-07', []], ['2026-03-06', []], ['2026-03-05', []], ['2026-03-04', []], ['2026-03-03', ['a-6']],
  ]);
  expect(day.before?.[0].entries[0]).toMatchObject({ quantity_multiplier: 1, food_item: food });
  expect(findMany).toHaveBeenCalledTimes(2);
});

it("another person's days are never in it", async () => {
  const { read } = setup();
  expect(JSON.stringify(await read('a', '2026-03-09', '7'))).not.toContain('b-1');
  expect(ids((await read('b', '2026-03-09', '7')).before)?.[0]).toEqual(['2026-03-08', ['b-1']]);
});

it('without `days`, with one day or with something that is no number the answer is what it was', async () => {
  const { read, findMany } = setup();
  const plain = await read('a', '2026-03-09');
  expect(plain).not.toHaveProperty('before');
  for (const days of ['1', '0', '-3', 'all', '']) expect(await read('a', '2026-03-09', days)).toEqual(plain);
  expect(findMany).toHaveBeenCalledTimes(6);
});

it('never more than seven days', async () => {
  const { read } = setup();
  expect((await read('a', '2026-03-09', '4000')).before).toHaveLength(6);
});

it('the photos of the earlier days come as they do for the day', async () => {
  const withPhotos = jest.fn(async (entries: Row[]) => entries.map((e) => ({ ...e, photo: { url: `signed:${e.id}` } })));
  const day = await setup({ withPhotos }).read('a', '2026-03-09', '2');
  expect(day.before?.[0].entries).toMatchObject([{ photo: { url: 'signed:a-1' } }, { photo: { url: 'signed:a-1-late' } }]);
});
