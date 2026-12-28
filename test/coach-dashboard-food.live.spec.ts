/**
 * CHALLENGE-LOG-FIX-BE: the food summary of GET /coach/dashboard, on a real database.
 *
 * CoachService.getDashboard adds up today's food in raw SQL, so only Postgres can say whether it runs. Built by the
 * whole migration chain (`prisma migrate deploy`, CI job community-live-tests).
 *
 * GATE: COMMUNITY_TEST_DATABASE_URL, set by that job. Unset: skipped with a logged reason.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { AuditService } from '../src/audit/audit.service';
import { CoachService } from '../src/coach/coach.service';
import { ConsentService } from '../src/consent/consent.service';
import { PrismaService } from '../src/prisma.service';
import { liveDbUrl } from './community/_support/community-db';
import { insertLiveUsers } from './community/_support/community-live-seed';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[coach-dashboard-food] COMMUNITY_TEST_DATABASE_URL not set — skipped.');
}

describeLive('GET /coach/dashboard food summary (live DB)', () => {
  let prisma: PrismaService;
  let service: CoachService;
  const coach = randomUUID();
  const otherCoach = randomUUID();
  const kim = randomUUID();
  const sam = randomUUID();
  const stranger = randomUUID();
  const people = [kim, sam, stranger, coach, otherCoach];
  const food = randomUUID();

  beforeAll(async () => {
    process.env.DATABASE_URL = liveDbUrl() ?? '';
    prisma = new PrismaService();
    await prisma.$connect();
    service = new CoachService(
      prisma,
      new AuditService(prisma),
      new ConsentService(prisma, new AuditService(prisma)),
    );

    await insertLiveUsers(prisma, [
      [coach, 'coach', 'Coach', null],
      [otherCoach, 'coach', 'Other coach', null],
      [kim, 'student', 'Kim', coach],
      [sam, 'student', 'Sam', coach],
      [stranger, 'student', 'Stranger', otherCoach],
    ]);
    await prisma.foodItem.create({
      data: {
        id: food,
        name: 'Oats',
        serving_description: '100 g',
        serving_size_grams: 100,
        calories: 200,
        protein_g: 10,
        carbs_g: 30,
        fat_g: 4,
      },
    });
  });

  afterAll(async () => {
    await prisma.loggedFoodEntry.deleteMany({ where: { user_id: { in: people } } });
    await prisma.foodItem.deleteMany({ where: { id: food } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  const eat = (user_id: string, quantity_multiplier: number, logged_at: Date) =>
    prisma.loggedFoodEntry.create({
      data: {
        user_id,
        food_item_id: food,
        meal_type: 'breakfast',
        quantity_multiplier,
        date: logged_at,
        logged_at,
      },
    });

  it('counts the food each of the coach own clients logged today, and nobody else', async () => {
    const now = new Date();
    await eat(kim, 1, now);
    await eat(kim, 1.5, now);
    await eat(kim, 4, new Date(now.getTime() - 48 * 3600_000));
    await eat(stranger, 3, now);

    expect(await service.getDashboard(coach, 'coach')).toEqual({
      logs_today: 1,
      total_kcal: 500,
      logging_rate: 0.5,
    });
  });
});
