/**
 * ACCOUNT-DATA-BE, live on the replayed migration chain.
 *
 * Download: client D has two assigned plans (one archived by the coach since), an old MealPlan row, and
 * an assignment the coach took away; client E has a plan too. The real DataExportService builds the files.
 *
 * Deletion: D and E have the same name and the same coach K; both are in K's space with member M. Every
 * writer that names a person has a row about D and one about E, new shape (with an id) and old shape
 * (without one). The real AccountDeletionService finalizes D, and then coach C, who shares a name with
 * coach C2 and with teammate T. After each run every row of Notification and PushOutbox is read as text.
 * ACCOUNT-DATA-2-BE: the rule for message notices written before the row held the sender, one case per
 * condition, and what it reads; and the meals of a day in the order the app shows them.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { eraseOldMessageNotices } from '../../src/account-deletion/others-notifications';
import { DataExportService } from '../../src/data-export/data-export.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('account-data-be-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

function stub<T>(value: unknown): T {
  return value as T;
}
const quiet = new Proxy(
  {},
  { get: (_t, p) => (p === 'then' ? undefined : async () => 'not_configured') },
);
type Deps = ConstructorParameters<typeof AccountDeletionService>;

(DB_URL ? describe : describe.skip)(
  'ACCOUNT-DATA-BE: the download and the notifications of others',
  () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const run = randomUUID().slice(0, 8);
    const DANA = `Dana ${run}`;
    /** FREE-PACKAGE-BE: what follows the name when a package was given for nothing (the last: a person without one). */
    const FREE_WORDS = [
      ' is a new client. Free package: Basics.',
      ' has a new free package: Basics.',
      ' joined. Free package: Basics.',
    ];
    const CASEY = `Casey ${run}`;
    const ids = Object.fromEntries(
      ['K', 'D', 'E', 'M', 'C', 'C2', 'T', 'P', 'P2'].map((tag) => [tag, randomUUID()]),
    ) as Record<'K' | 'D' | 'E' | 'M' | 'C' | 'C2' | 'T' | 'P' | 'P2', string>;
    const { K, D, E, M, C, C2, T, P, P2 } = ids;
    const day = (n: number) => new Date(Date.UTC(2026, 10, n, 9));

    /** Runs inside the deletion's transaction, after its rows are written (the storage purge step). */
    let middle: () => Promise<void> = async () => undefined;
    const deletion = new AccountDeletionService(
      prisma,
      stub<Deps[1]>({ write: async () => undefined }),
      stub<Deps[2]>({ get: () => undefined }),
      stub<Deps[3]>({
        getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }),
      }),
      stub<Deps[4]>(quiet),
      stub<Deps[5]>({
        collect: async () => [],
        withoutRetainedMedia: async () => [],
        purge: async () => (await middle(), { removed: 0, byKind: {} }),
      }),
      stub<Deps[6]>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
      }),
      stub<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    const finalize = (id: string) => deletion.finalizeUserDeletion(id, { mode: 'admin' });

    const notifications = new NotificationsService(prisma);
    const messages = new MessageReceivedEmitter(notifications);
    const bookings = new BookingEmitter(notifications, prisma);

    const note = (
      user_id: string,
      kind: string,
      body: string,
      payload: Prisma.InputJsonObject,
      extra: object = {},
    ) => prisma.notification.create({ data: { user_id, kind, body, payload, ...extra } });
    const push = (
      user_id: string,
      kind: string,
      body: string,
      context: Prisma.InputJsonObject,
      dedupe_key: string,
    ) =>
      prisma.pushOutbox.create({
        data: {
          user_id,
          kind,
          collapse_key: kind,
          title: 'TGP',
          body,
          data: {},
          context,
          dedupe_key,
        },
      });
    /** Ids of the rows of both tables whose text, in any column, holds `needle`. */
    const holding = async (needle: string) => {
      const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT n."id" FROM "Notification" n WHERE strpos(row_to_json(n)::text, ${needle}) > 0
      UNION ALL
      SELECT o."id" FROM "PushOutbox" o WHERE strpos(row_to_json(o)::text, ${needle}) > 0`;
      return rows.map((r) => r.id).sort();
    };
    let slot = 10;
    const session = (coach_id: string, client_id: string) => {
      const [start_at, end_at] = [day(slot), day((slot += 1))];
      return prisma.coachingSession.create({
        data: { coach_id, client_id, title: 'Call', start_at, end_at, status: 'scheduled' },
      });
    };
    const said = (coach_id: string, client_id: string, sender_id: string, at: number) =>
      prisma.coachMessage.create({
        data: { coach_id, client_id, sender_id, body: 'hi', created_at: day(at) },
      });

    /** One row of every writer that names client `who`, for coach K and for space member M. */
    const namesClient = async (who: string) => {
      const s = await session(K, who);
      await said(K, who, who, 3);
      await messages.emit(K, { senderName: DANA, threadId: who, senderId: who });
      await bookings.emitRequested({
        coachUserId: K,
        clientDisplayName: DANA,
        sessionId: s.id,
        requestedAt: day(1),
        scheduledAt: day(20),
        notes: null,
      });
      await note(
        K,
        'missed_checkin',
        `${DANA} missed a check-in`,
        { clientUserId: who },
        { deep_link: `tgp://coach/clients/${who}` },
      );
      await note(K, 'coach_alert', `${DANA}'s payment failed`, {
        type: 'payment_failed',
        clientUserId: who,
      });
      const plan = await note(
        K,
        'coach_new_purchase',
        `${DANA} just bought Strong ($99.00)`,
        {
          purchase_id: `p-${who}`,
          buyer_id: who,
          package_name: 'Strong',
          amount_cents: 9900,
          currency: 'usd',
        },
        { created_at: day(5) },
      );
      // FREE-PACKAGE-BE: the sentences of a package that was given for nothing.
      const given = [];
      for (const words of FREE_WORDS) {
        given.push(
          await note(K, 'coach_new_purchase', `${DANA}${words}`, {
            ...{ purchase_id: `f-${who}`, buyer_id: who, package_name: 'Basics', is_free: true },
          }),
        );
      }
      const moved = await note(
        K,
        'coach_client_moved',
        `${DANA} has moved to another coach.`,
        { client_id: who },
        { created_at: day(6) },
      );
      const paid = await note(K, 'first_payment', 'You got your first payment', {
        amount: 99,
        clientId: who,
      });
      const draft = await prisma.aiActionDraft.create({
        data: { capability: 'draft.note', payload: {}, subject_user_id: who },
      });
      await note(M, 'meal_plan_assigned', `Same plan as ${DANA}`, { aiDraftId: draft.id });
      await push(
        M,
        'community_mention',
        `${DANA} mentioned you in Space`,
        { spacePush: { from: DANA, senderId: who } },
        `mention:${who}`,
      );
      await push(
        K,
        'booking_reminder_24h',
        'You have a session tomorrow',
        { sessionId: s.id, otherPartyDisplayName: DANA },
        `r24:${s.id}`,
      );
      const brief_date = who === D ? '2026-11-02' : '2026-11-03';
      await prisma.coachBrief.create({
        data: { coach_id: K, brief_date, brief_context: { client: { user_id: who, name: DANA } } },
      });
      await push(K, 'coach_brief', `${DANA} is on a streak`, {}, `coach_brief:${K}:${brief_date}`);
      return { plan, given, moved, paid };
    };

    const person = async (name: string, coach_id: string | null = null): Promise<string> => {
      const id = randomUUID();
      const role = coach_id ? 'student' : 'coach';
      const email = `adb-${id}@example.com`;
      await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
      return id;
    };

    let dana: Awaited<ReturnType<typeof namesClient>>;
    let secondDanaRows: string[] = [];

    beforeAll(async () => {
      const people = [
        [K, 'Kim', 'coach', null],
        [D, DANA, 'student', K],
        [E, DANA, 'student', K],
        [M, 'Mo', 'student', K],
        [C, CASEY, 'coach', null],
        [C2, CASEY, 'coach', null],
        [T, CASEY, 'coach', null],
        [P, 'Pat', 'student', C],
        [P2, 'Pia', 'student', C2],
      ] as const;
      for (const [id, name, role, coach_id] of people) {
        await prisma.user.create({
          data: { id, supabase_id: id, email: `adb-${id}@example.com`, name, role, coach_id },
        });
      }
      const space = await prisma.communityWorkspace.create({
        data: { coach_id: K, name: 'Space', slug: `adb-${run}` },
      });
      const cohort = await prisma.communityCohort.create({
        data: { workspace_id: space.id, name: 'All' },
      });
      for (const user_id of [D, E, M]) {
        await prisma.communityMembership.create({
          data: { workspace_id: space.id, cohort_id: cohort.id, user_id },
        });
      }
      await namesClient(E);
      secondDanaRows = await holding(DANA);
      dana = await namesClient(D);
    });
    afterAll(() => prisma.$disconnect());

    describe('the download', () => {
      const exporter = new DataExportService(prisma);
      const build = Reflect.get(exporter, '_buildArchive') as (
        u: string,
        e: string,
      ) => Promise<{ buffer: Buffer }>;
      const download = async (
        who: string,
      ): Promise<Record<string, Array<Record<string, unknown>>>> =>
        JSON.parse((await build.call(exporter, who, randomUUID())).buffer.toString('utf8'));

      it("holds every plan a coach assigned to this person, as the app shows it, and nobody else's", async () => {
        const recipe = await prisma.recipe.create({
          data: {
            title: `Internal ${run}`,
            created_by_id: K,
            prep_time_min: 1,
            cook_time_min: 1,
            servings: 1,
            calories: 1,
            protein: 1,
            carbs: 1,
            fat: 1,
          },
        });
        const meal = (name: string) =>
          prisma.mealTemplate.create({
            data: {
              coach_id: K,
              name,
              description: 'Add salt',
              calories_kcal: 500,
              protein_g: 40,
              carbs_g: 50,
              fats_g: 10,
              fiber_g: 6,
              items: [
                { name: 'Rice', grams: 150 },
                { name: 'Egg', portion: '2' },
              ],
              swap_template_ids: [`swap-${run}`],
              recipe_id: recipe.id,
            },
          });
        const [oats, bowl] = [await meal('Oats'), await meal('Bowl')];
        const plan = (name: string, archived_at: Date | null = null) =>
          prisma.dailyMealPlan.create({
            data: {
              coach_id: K,
              name,
              notes: 'Drink water',
              archived_at,
              slots: {
                create: [
                  {
                    slot_label: 'lunch',
                    order: 0,
                    time_of_day: '12:30',
                    meal_template_id: bowl.id,
                  },
                  {
                    slot_label: 'breakfast',
                    order: 0,
                    time_of_day: '08:00',
                    meal_template_id: oats.id,
                  },
                ],
              },
            },
          });
        const [now, before, foreign, away, template] = [
          await plan('Cut'),
          await plan('Bulk', day(4)),
          await plan('Not yours'),
          await plan('Taken away'),
          await plan('Template'),
        ];
        const assign = (
          client_id: string,
          daily_meal_plan_id: string,
          starts: number,
          ends: number | null,
        ) =>
          prisma.dailyMealPlanAssignment.create({
            data: {
              client_id,
              daily_meal_plan_id,
              assigned_by_coach_id: K,
              starts_on: day(starts),
              ends_on: ends ? day(ends) : null,
              ai_draft_id: `draft-${randomUUID()}`,
              drip_drop_id: `drop-${randomUUID()}`,
            },
          });
        const second = await assign(D, now.id, 9, null);
        const first = await assign(D, before.id, 1, 8);
        await assign(E, foreign.id, 1, null);
        // Taken away before it began: the app deletes the assignment row (endAssignment).
        await prisma.dailyMealPlanAssignment.delete({
          where: { id: (await assign(D, away.id, 25, null)).id },
        });
        await prisma.mealPlan.create({
          data: { coach_id: K, client_id: D, title: 'Old sheet', items: [] },
        });

        const mine = await download(D);
        const line = (name: string, slot: string, time: string) => ({
          slot,
          time_of_day: time,
          name,
          description: 'Add salt',
          calories_kcal: 500,
          protein_g: 40,
          carbs_g: 50,
          fats_g: 10,
          fiber_g: 6,
          items: [
            { name: 'Rice', grams: 150 },
            { name: 'Egg', portion: '2' },
          ],
        });
        const meals = [line('Oats', 'breakfast', '08:00'), line('Bowl', 'lunch', '12:30')];
        expect(mine.assigned_meal_plans).toEqual([
          {
            id: first.id,
            assigned_by_coach_id: K,
            starts_on: '2026-11-01T00:00:00.000Z',
            ends_on: '2026-11-08T00:00:00.000Z',
            created_at: first.created_at.toISOString(),
            plan: { id: before.id, name: 'Bulk', notes: 'Drink water', meals },
          },
          {
            id: second.id,
            assigned_by_coach_id: K,
            starts_on: '2026-11-09T00:00:00.000Z',
            ends_on: null,
            created_at: second.created_at.toISOString(),
            plan: { id: now.id, name: 'Cut', notes: 'Drink water', meals },
          },
        ]);
        expect(mine.meal_plans.map((r) => r.title)).toEqual(['Old sheet']);
        for (const leak of [
          'Not yours',
          'Taken away',
          'draft-',
          'drop-',
          `swap-${run}`,
          recipe.id,
        ]) {
          expect(JSON.stringify(mine)).not.toContain(leak);
        }
        expect(
          (await download(E)).assigned_meal_plans.map((r) => (r.plan as { name: string }).name),
        ).toEqual(['Not yours']);
        // The coach's own templates are not a plan assigned to the coach.
        const theirs = await download(K);
        expect(theirs.assigned_meal_plans).toEqual([]);
        expect(JSON.stringify(theirs)).not.toContain(template.id);
      });

      it('the meals of a day stand in the order the app shows: by the clock, or by meal when one has no time', async () => {
        const client = await person('Fay', K);
        const food = { calories_kcal: 1, protein_g: 1, carbs_g: 1, fats_g: 1 };
        const oats = await prisma.mealTemplate.create({
          data: { coach_id: K, name: 'Oats', items: [], ...food },
        });
        const assign = async (starts: number, slots: Array<[string, number, string | null]>) => {
          const create = slots.map(([slot_label, order, time_of_day]) => ({
            ...{ slot_label, order, time_of_day, meal_template_id: oats.id },
          }));
          const plan = await prisma.dailyMealPlan.create({
            data: { coach_id: K, name: `Day ${starts}`, slots: { create } },
          });
          await prisma.dailyMealPlanAssignment.create({
            data: {
              ...{ client_id: client, daily_meal_plan_id: plan.id },
              ...{ assigned_by_coach_id: K, starts_on: day(starts) },
            },
          });
        };
        const timed: Array<[string, number, string | null]> = [
          ['postworkout', 0, '18:00'],
          ['snack', 1, '10:00'],
          ['snack', 0, '16:00'],
          ['dinner', 0, '19:00'],
          ['preworkout', 0, '08:00'],
          ['lunch', 0, '12:30'],
          ['breakfast', 0, '08:00'],
        ];
        await assign(1, timed);
        await assign(
          2,
          timed.map(([label, order, time]) => [label, order, label === 'lunch' ? null : time]),
        );
        const days = (await download(client)).assigned_meal_plans.map((row) =>
          (row.plan as { meals: Array<{ slot: string; time_of_day: string | null }> }).meals.map(
            (meal) => `${meal.slot} ${meal.time_of_day}`,
          ),
        );
        expect(days).toEqual([
          [
            'breakfast 08:00',
            'preworkout 08:00',
            'snack 10:00',
            'lunch 12:30',
            'snack 16:00',
            'postworkout 18:00',
            'dinner 19:00',
          ],
          [
            'breakfast 08:00',
            'lunch null',
            'dinner 19:00',
            'snack 16:00',
            'snack 10:00',
            'preworkout 08:00',
            'postworkout 18:00',
          ],
        ]);
      });
    });

    describe('a client is deleted', () => {
      it('stopped in the middle, nothing has changed', async () => {
        const before = await holding(DANA);
        expect(before.length).toBeGreaterThan(2 * secondDanaRows.length - 1);
        middle = async () => {
          throw new Error('stopped');
        };
        await expect(finalize(D)).rejects.toThrow('stopped');
        expect(await holding(DANA)).toEqual(before);
      });

      it('no row of anyone holds their name, also one written while it runs; the other Dana keeps every row', async () => {
        middle = async () => {
          await messages.emit(K, { senderName: DANA, threadId: D, senderId: D });
          // A booking notice names its session, and by now the session no longer names the client.
          await bookings.emitCancelled({
            recipientUserId: K,
            recipientRole: 'coach',
            ...{ otherUserId: D },
            cancellingPartyDisplayName: DANA,
            sessionId: randomUUID(),
            scheduledAt: day(20),
            cancelReason: null,
          });
        };
        await expect(finalize(D)).resolves.toMatchObject({ outcome: 'finalized' });
        middle = async () => undefined;
        expect(await holding(DANA)).toEqual(secondDanaRows);
      });

      it('the money rows keep their amount and date and lose only the name', async () => {
        const row = (id: string) => prisma.notification.findUnique({ where: { id } });
        expect(await row(dana.plan.id)).toEqual({
          ...dana.plan,
          body: 'Deleted user just bought Strong ($99.00)',
        });
        for (const [n, words] of FREE_WORDS.entries()) {
          expect(await row(dana.given[n].id)).toEqual({
            ...dana.given[n],
            body: `Deleted user${words}`,
          });
        }
        expect(await row(dana.moved.id)).toEqual({
          ...dana.moved,
          body: 'Deleted user has moved to another coach.',
        });
        expect(await row(dana.paid.id)).toEqual(dana.paid);
      });

      it('a second run changes nothing, and the nightly run takes a row that came in late', async () => {
        const all = async () =>
          (await prisma.notification.count()) + (await prisma.pushOutbox.count());
        const before = await all();
        await expect(finalize(D)).resolves.toEqual({
          outcome: 'skipped',
          reason: 'already_deleted',
        });
        expect(await all()).toBe(before);
        await messages.emit(K, { senderName: DANA, threadId: D, senderId: D });
        await push(
          M,
          'community_mention',
          `${DANA} mentioned you in Space`,
          { spacePush: { from: DANA, senderId: D } },
          'late',
        );
        await deletion.runFinalizeCron();
        expect(await holding(DANA)).toEqual(secondDanaRows);
        expect(await all()).toBe(before);
      });
    });

    it("a coach is deleted: their client's lists lose them; a namesake coach and a namesake teammate stay", async () => {
      const old = (reader: string, at: number) =>
        note(
          reader,
          'message_received',
          `New message from ${CASEY}`,
          { senderName: CASEY, threadId: reader },
          { deep_link: `tgp://messages/${reader}`, created_at: day(at) },
        );
      await said(C, P, C, 1);
      await old(P, 1); // from C, before rows held the sender
      await said(C, P, T, 2);
      const teammate = await old(P, 2); // from T, who writes in the same chat under the same name
      await said(C, P, C, 3);
      await note(
        P,
        'message_received',
        'New message from Cas',
        { senderName: 'Cas', threadId: P },
        { created_at: day(3) },
      ); // C's earlier name
      await messages.emit(P, { senderName: CASEY, threadId: P, senderId: C });
      const s = await session(C, P);
      await bookings.emitConfirmed({
        clientUserId: P,
        coachDisplayName: CASEY,
        sessionId: s.id,
        scheduledAt: day(20),
      });
      await note(P, 'coach_nudge', `${CASEY} says hi`, { coach_id: C });
      const pack = await prisma.coachPackage.create({
        data: { coach_id: C, name: 'Strong', amount_cents: 9900 },
      });
      const sale = await prisma.clientPurchase.create({
        data: {
          client_user_id: P,
          coach_user_id: C,
          package_id: pack.id,
          amount_cents: 9900,
          stripe_checkout_session_id: `adb-cs-${run}`,
          idempotency_key: `adb-ik-${run}`,
        },
      });
      const dunning = await prisma.dunningState.create({ data: { purchase_id: sale.id } });
      await note(P, 'dunning_blocker', `Your bank opened a dispute with ${CASEY}`, {
        variant: 'lr_day3',
        dunningStateId: dunning.id,
      });
      await push(
        P,
        'dunning_blocker',
        `Your bank opened a dispute with ${CASEY}`,
        {},
        `dunning_v2:${dunning.id}:push:1`,
      );
      // The namesake's own client.
      await said(C2, P2, C2, 1);
      const theirs = await old(P2, 1);
      const kept = [teammate.id, theirs.id].sort();

      await expect(finalize(C)).resolves.toMatchObject({ outcome: 'finalized' });
      expect(await holding(CASEY)).toEqual(kept);
      expect(await holding('from Cas"')).toEqual([]);
      await deletion.runFinalizeCron();
      expect(await holding(CASEY)).toEqual(kept);
      expect(await holding(DANA)).toEqual(secondDanaRows);
    });

    describe('message notices from before the row held the sender', () => {
      const old = (reader: string, chat: string, shown: string, at: number) =>
        note(
          reader,
          'message_received',
          `New message from ${shown}`,
          { senderName: shown, threadId: chat },
          { created_at: day(at) },
        );
      const left = async (rows: Array<{ id: string }>) =>
        (
          await prisma.notification.findMany({
            where: { id: { in: rows.map((row) => row.id) } },
            orderBy: { created_at: 'asc' },
          })
        ).map((row) => row.id);

      it('a teammate who had the same name keeps the notice of their own message', async () => {
        const coach = await person('Ned');
        const teammate = await person('Ned Jones'); // was Ned
        const client = await person('Pam', coach);
        await said(coach, client, coach, 1);
        const own = await old(client, client, 'Ned', 1);
        await said(coach, client, teammate, 2);
        const theirs = await old(client, client, 'Ned', 2);
        // The author of this one is not known any more: that account is gone.
        await said(coach, client, coach, 3);
        await prisma.coachMessage.updateMany({
          where: { client_id: client, created_at: day(3) },
          data: { sender_id: null },
        });
        const unknown = await old(client, client, 'Ned', 3);
        // Nor does a deleted account whose id is still on the message keep a notice.
        const gone = await person('Deleted user');
        await prisma.user.update({ where: { id: gone }, data: { deleted_at: day(1) } });
        await said(coach, client, gone, 4);
        const deleted = await old(client, client, 'Ned', 4);
        await finalize(coach);
        expect(await left([own, theirs, unknown, deleted])).toEqual([theirs.id]);
      });

      it('a team member who only wrote in the chat is deleted: the notices go, also under two earlier names', async () => {
        const coach = await person('Kit');
        const member = await person('Ivy Three');
        const client = await person('Pam', coach);
        const rows = [];
        for (const [i, shown] of ['Ivy One', 'Ivy Two', 'Ivy Three'].entries()) {
          await said(coach, client, member, 3 * i + 1);
          await said(coach, client, client, 3 * i + 2); // the reader's own answer is not what it announces
          rows.push(await old(client, client, shown, 3 * i + 3));
        }
        await said(coach, client, coach, 10);
        const kept = await old(client, client, 'Kit', 10);
        await finalize(member);
        expect(await left([...rows, kept])).toEqual([kept.id]);
      });

      it('a notice in a chat the person never wrote in stays, though its author is not known', async () => {
        const coach = await person('Ola');
        const stranger = await person('Uma');
        const client = await person('Pam', stranger);
        const row = await old(client, client, 'Ola', 1);
        await finalize(coach);
        expect(await left([row])).toEqual([row.id]);
      });

      it('an earlier name stays when somebody else in the same chat has it today', async () => {
        const coach = await person('Eve Stone'); // was Eve
        const teammate = await person('Eve');
        const client = await person('Pam', coach);
        await said(coach, client, coach, 1);
        const shared = await old(client, client, 'Eve', 1);
        const earlier = await old(client, client, 'Eva', 2);
        await said(coach, client, teammate, 3);
        await finalize(coach);
        expect(await left([shared, earlier])).toEqual([shared.id]);
      });

      it.each(['J', '100%_', `O'"Neil`, 'back\\slash'])(
        'the name %s is taken letter by letter',
        async (name) => {
          const coach = await person(name);
          const client = await person('Pam', coach);
          const rows = [];
          for (const shown of [name, `${name}x`, `x${name}`, name.toLowerCase() + ' ']) {
            rows.push(await old(client, client, shown, rows.length + 1));
          }
          await finalize(coach);
          expect(await left(rows)).toEqual(rows.slice(1).map((row) => row.id));
        },
      );

      /** Rows of `table` read by the rule, and rows in it. Everything is undone. */
      const reads = async (table: 'User' | 'CoachMessage', mine: number, others: number) => {
        const coach = await person('New Name');
        const client = await person('Pam', coach);
        const other = await person('Oda');
        const theirClient = await person('Pip', other);
        const undo = new Error('undo');
        let result = { read: 0, rows: 0, gone: 0 };
        const count = async (tx: Prisma.TransactionClient) => {
          const [row] = await tx.$queryRaw<{ n: number }[]>`
            SELECT (seq_tup_read + COALESCE(idx_tup_fetch, 0))::int AS n
              FROM pg_stat_xact_user_tables WHERE relname = ${table}`;
          return row.n;
        };
        await prisma
          .$transaction(
            async (tx) => {
              await tx.$executeRaw`
                INSERT INTO "User" ("id", "supabase_id", "email", "name")
                SELECT v, v, v || '@example.com', 'Somebody'
                  FROM (SELECT ${run} || '-' || i AS v FROM generate_series(1, 500) i) q`;
              for (const [who, chat, notices, messages, wrote] of [
                [coach, client, mine, 200, day(2)],
                [other, theirClient, others, 5000, day(1)],
              ] as const) {
                await tx.$executeRaw`
                  INSERT INTO "CoachMessage" ("id", "coach_id", "client_id", "sender_id", "created_at")
                  SELECT gen_random_uuid()::text, ${who}, ${chat}, ${who}, ${wrote}
                    FROM generate_series(1, ${messages}::int)`;
                await tx.$executeRaw`
                  INSERT INTO "Notification" ("id", "user_id", "kind", "body", "payload", "created_at")
                  SELECT gen_random_uuid()::text, ${chat}, 'message_received', 'New message from Old Name',
                         jsonb_build_object('senderName', 'Old Name', 'threadId', ${chat}), ${day(3)}
                    FROM generate_series(1, ${notices}::int)`;
              }
              // 200 other people wrote in the person's chat before.
              await tx.$executeRaw`
                INSERT INTO "CoachMessage" ("id", "coach_id", "client_id", "sender_id", "created_at")
                SELECT gen_random_uuid()::text, ${coach}, ${client}, ${run} || '-' || i, ${day(1)}
                  FROM generate_series(1, 200) i`;
              await tx.$executeRaw`ANALYZE "User", "CoachMessage", "Notification"`;
              const rows = table === 'User' ? await tx.user.count() : await tx.coachMessage.count();
              const before = await count(tx);
              const gone = await eraseOldMessageNotices(tx, coach);
              result = { read: (await count(tx)) - before, rows, gone };
              throw undo;
            },
            { timeout: 60_000 },
          )
          .catch((err: unknown) => {
            if (err !== undo) throw err;
          });
        return result;
      };

      it('many notices under an earlier name: the accounts are read a few times, not once per notice', async () => {
        const { read, rows, gone } = await reads('User', 300, 0);
        expect(gone).toBe(300);
        expect(read).toBeLessThan(5 * rows);
      });

      it("the author is looked up for this person's chats only, not for every old notice there is", async () => {
        const { read, rows, gone } = await reads('CoachMessage', 5, 300);
        expect(gone).toBe(5);
        expect(read).toBeLessThan(5 * rows);
      });
    });
  },
);
