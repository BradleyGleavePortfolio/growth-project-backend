/**
 * ROMAN-LOGS on a real database: a message that holds only a log box is no "Past question" of Path Copilot, and a line of
 * the box is logged, undone and logged again under one key, read from the client's own rows. No policy changes.
 * Gate: TEST_DATABASE_URL (no URL -> skip, except under CI=true).
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { CopilotService } from '../../src/copilot/copilot.service';
import { LogBoxService } from '../../src/copilot/log-box.service';
import { saysLogged, storedLogBoxOf, type StoredLogBox } from '../../src/copilot/log-box';
import { FoodService } from '../../src/food/food.service';
import { LogService } from '../../src/log/log.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import type { PrismaService } from '../../src/prisma.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { noServices } from '../utils/food-lists';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('log-box-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('the log box on a real database', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = fakeOf<PrismaService>(prisma);
  const food = new FoodService(db);
  const [client, session, path, box, item] = Array.from({ length: 5 }, () => randomUUID());
  const line = { asked: 'eggs', status: 'not_found', amount_said: false, vague: null, food: null };
  const stored: StoredLogBox = {
    v: 1,
    day: '2026-12-28',
    meal: 'breakfast',
    replaces_text: true,
    expires_at: '2027-12-30T08:00:00.000Z',
    dismissed_at: null,
    removed: [],
    lines: [{ ...line, status: 'not_found', options: [], measures: [] }],
  };

  beforeAll(async () => {
    await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role")
      VALUES (${client}, ${randomUUID()}, ${`logbox-${client}`}, 'RLS user', 'student'::"Role")`;
    await prisma.$executeRaw`INSERT INTO "RomanSession" ("id", "user_id", "surface", "day_key", "updated_at")
      VALUES (${session}, ${client}, 'client'::"RomanSurface", '2026-12-28', now())`;
    const message = (id: string, copilot: object) => prisma.$executeRaw`
      INSERT INTO "RomanMessage" ("id", "session_id", "user_id", "role", "content", "copilot")
      VALUES (${id}, ${session}, ${client}, 'roman'::"RomanMessageRole", 'Here.', ${JSON.stringify(copilot)}::jsonb)`;
    await message(path, { question_id: null, sources: [], suggestion_id: null });
    await message(box, { box: stored });
    await prisma.foodItem.create({
      data: {
        ...{ id: item, name: 'Egg, whole, raw', category: 'generic', nutrient_basis: 'PER_100G' },
        ...{ calories: 143, protein_g: 12.6, carbs_g: 0.7, fat_g: 9.5 },
        ...{ serving_description: '2 large (100g)', serving_size_grams: 100 },
      },
    });
  });
  afterAll(() => prisma.$disconnect());

  it('Past questions hold the Path Copilot answer and not the box', async () => {
    const svc = new CopilotService(db, fakeOf<AiEgressService>({}));
    const page = await svc.questions({ id: client, role: 'student', coach_id: 'coach-k' });
    expect(page.items.map((q) => q.message_id)).toEqual([path]);
    expect(page.total).toBe(1);
  });

  it('one key is one entry: save twice, undo, save again', async () => {
    const log = new LogService(
      db,
      food,
      fakeOf<AnalyticsService>({ capture: () => undefined }),
      fakeOf<PtmService>({ emit: () => undefined }),
      fakeOf<ClientAIContextService>({ invalidateForUser: () => undefined }),
    );
    const boxes = new LogBoxService(db, food);
    const save = () =>
      log.logFood(client, {
        ...{ date: '2026-12-28', meal_type: 'breakfast' as const, food_item_id: item },
        ...{
          quantity_multiplier: 1,
          original_quantity: 1,
          original_unit: 'serving',
          client_uuid: `${box}:0`,
        },
      });
    const state = async () => {
      const view = (
        await boxes.views(client, [{ id: box, copilot: { box: stored } as never }])
      ).get(box);
      return [view?.state, view?.lines[0].entry_id ?? null, view?.total?.kcal ?? null];
    };
    expect(await state()).toEqual(['waiting', null, null]);
    const first = await save();
    expect((await save()).id).toBe(first.id);
    expect(await state()).toEqual(['done', first.id, 143]);
    await prisma.loggedFoodEntry.delete({ where: { id: first.id } });
    expect(await state()).toEqual(['waiting', null, null]);
    expect((await save()).id).not.toBe(first.id);
    expect((await state())[0]).toBe('done');
  });

  it('a correction finds the box of its own chat, logged or not, and closes it', async () => {
    noServices();
    const boxes = new LogBoxService(db, food);
    const clock = { timezone: 'America/Los_Angeles', local_date: '2026-12-28' };
    const make = (chatId: string) =>
      boxes.make(
        client,
        { foods: [{ name: 'eggs', amount: 3 }], day: 'today' },
        { message: 'make it 3', earlier: 'two eggs', chatId },
        { ...clock, local_time: '08:10', local_weekday: 'Monday' },
      );
    expect(await make(session)).toEqual({ box: null, say: saysLogged('breakfast'), replaces: [] });
    await prisma.loggedFoodEntry.deleteMany({ where: { client_uuid: `${box}:0` } });
    expect((await make(randomUUID())).replaces).toEqual([]);
    const made = await make(session);
    expect(made).toMatchObject({
      box: { keys: [`${box}:0`], lines: [{ asked: 'eggs' }] },
      replaces: [{ id: box, lines: [0] }],
    });
    await boxes.close(randomUUID(), made.replaces);
    const row = async () =>
      storedLogBoxOf((await prisma.romanMessage.findUnique({ where: { id: box } }))?.copilot);
    expect(await row()).not.toHaveProperty('moved');
    await boxes.close(client, made.replaces);
    expect(await row()).toMatchObject({ moved: [0], lines: stored.lines });
    jest.restoreAllMocks();
  });
});
