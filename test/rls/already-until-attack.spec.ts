/**
 * SEVERAL-CLIENTS-BE, points 1 to 3, 5 to 8 and 11 on a real Postgres with every migration in it. Made-up people,
 * new clients for every case: head coaches K (Kim) and Z, and S, a sub-coach seated on Kim's team. The routes go
 * over HTTP. Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 * The cases of ALREADY-UNTIL-BE carry its name and the number of its own point.
 */
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { BroadcastDispatcherService } from "../../src/broadcasts/broadcast-dispatcher.service";
import { BroadcastScopeService } from "../../src/broadcasts/broadcast-scope.service";
import { BroadcastsService } from "../../src/broadcasts/broadcasts.service";
import { SegmentResolverService } from "../../src/broadcasts/segment-resolver.service";
import { PrismaService } from "../../src/prisma.service";
import { RealMealPlansService } from "../../src/real-meal-plans/real-meal-plans.service";
import { SubCoachScopeService } from "../../src/sub-coach/sub-coach-scope.service";
import { WorkoutBuilderService } from "../../src/workout-builder/workout-builder.service";
import { liveTestDatabaseUrl } from "../utils/live-test-db";
import { outcomes, severalClientsApp } from "../utils/several-clients-app";
import { stub } from "../utils/trial-fakes";

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === "true") {
  throw new Error(
    "several-clients: CI=true but no TEST_DATABASE_URL; refusing to skip.",
  );
}
const [given, has, no] = [
  "assigned",
  "already_assigned",
  "failed:not_your_client",
];
const failed = "failed:assign_failed";
const [LAST, MON, TUE, SUN] = [
  "2027-01-11",
  "2027-01-18",
  "2027-01-19",
  "2027-01-24",
];

(DB_URL ? describe : describe.skip)("attack", () => {
  const url = DB_URL.replace("connection_limit=1", "connection_limit=8");
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const quiet = async () => undefined;
  const news: string[] = [];
  const sendPush = async (p: { user_id?: string }) =>
    void news.push(String(p.user_id));
  const told = { createNotification: quiet, sendPush };
  const silent = stub<never>({
    ...told,
    write: quiet,
    pingChat: quiet,
    emit: quiet,
  });
  const meals = new RealMealPlansService(prisma, silent);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, silent);
  const app = severalClientsApp(meals, builder);
  const [K, Z, S] = Array.from({ length: 3 }, () => randomUUID());

  const person = async (
    coach_id: string | null,
    name = "Live person",
    id = randomUUID(),
  ) => {
    const role = [K, Z, S].includes(id)
      ? ("coach" as const)
      : ("student" as const);
    const email = `${id}@example.test`;
    await prisma.user.create({
      data: { id, supabase_id: id, email, name, role, coach_id },
    });
    return id;
  };
  const people = (n: number) =>
    Promise.all(Array.from({ length: n }, () => person(K)));
  const move = (id: string, coach_id: string | null) =>
    prisma.user.update({ where: { id }, data: { coach_id } });
  const mealPlan = async (name = "Lean week", coach_id = K) =>
    (await prisma.dailyMealPlan.create({ data: { coach_id, name } })).id;
  const workout = async (_name?: string, coach_id = K) => {
    const bench = {
      exercise_external_id: "bench",
      order: 0,
      sets: 3,
      reps_or_duration_seconds: 8,
    };
    const own = { coach_id, name: "Push day", type: "strength" as const };
    return (
      await prisma.workoutPlan.create({
        data: { ...own, exercises: { create: bench } },
      })
    ).id;
  };
  const press = async (path: string, body: object, by: string) =>
    (await (await app).post(by, `${path}/assignments/several`, body)).data;
  const giveMeal = (
    id: string,
    client_ids: string[],
    from = MON,
    ends_on?: string,
    by = K,
  ) =>
    press(
      `/coach/daily-meal-plans/${id}`,
      { client_ids, starts_on: from, ends_on },
      by,
    );
  const giveWorkout = (
    id: string,
    client_ids: string[],
    day = MON,
    _to?: string,
    by = K,
  ) => {
    const when = {
      scheduled_for: `${day}T12:00:00.000Z`,
      scheduled_time: "07:30",
    };
    return press(`/workout-plans/${id}`, { client_ids, ...when }, by);
  };
  const mealRows = (daily_meal_plan_id: string) =>
    prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id } });
  const include = { snapshot: true };
  const workoutRows = (workout_plan_id: string) =>
    prisma.clientWorkoutAssignment.findMany({
      where: { workout_plan_id },
      include,
    });
  /** Both kinds the same way: a new plan of Kim's, the press, and who has it. */
  const each = [
    {
      kind: "a meal plan",
      plan: mealPlan,
      give: giveMeal,
      rows: mealRows,
      by: meals,
    },
    {
      kind: "a workout",
      plan: workout,
      give: giveWorkout,
      rows: workoutRows,
      by: builder,
    },
  ];
  /** Runs `during` while another connection holds what `sql` locks: a client's account, or a (plan, client). */
  const whileHeld = <T>(holds: Prisma.Sql[], during: () => Promise<T>) =>
    prisma.$transaction(
      async (tx) => {
        for (const sql of holds) await tx.$executeRaw(sql);
        return during();
      },
      { timeout: 25_000 },
    );
  const account = (id: string) =>
    Prisma.sql`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`;
  const pair = (plan: string, client: string) =>
    Prisma.sql`SELECT pg_advisory_xact_lock(${0x47495645}::int4, hashtext(${`${plan}:${client}`}))`;

  beforeAll(async () => {
    await person(null, "Kim", K);
    await person(null, "Zoe", Z);
    await person(K, "Sam", S);
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: K, sub_coach_id: S },
    });
  }, 60_000);
  afterAll(async () => {
    await (await app).close();
    await prisma.$disconnect();
  });

  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const say = (s: string) => void process.stdout.write(`attack ${s}\n`);
  const ids = (rows: Array<{ client_id: string }>) =>
    rows.map((r) => r.client_id).sort();
  const take = async () => {
    await wait(300);
    return news.splice(0).sort();
  };

  it.each(each)(
    "a1: $kind: a row held 8 seconds in the middle of ten clients",
    async (k) => {
      const [id, ten] = [await k.plan(), await people(10)];
      await take();
      const start = Date.now();
      let answer = k.give(id, []);
      let took = 0;
      await whileHeld([account(ten[4])], async () => {
        answer = k.give(id, ten);
        void answer.then(() => (took = Date.now() - start));
        await wait(8000);
        expect(ids(await k.rows(id))).toEqual(
          ten.filter((_, i) => i !== 4).sort(),
        );
      });
      const out = outcomes(await answer);
      say(`a1 ${k.kind}: ${took} ms, ${out.join(" ")}`);
      expect(out).toEqual(ten.map((_, i) => (i === 4 ? failed : given)));
      expect(took).toBeLessThan(7000);
      expect(await take()).toEqual(ten.filter((_, i) => i !== 4).sort());
      expect(outcomes(await k.give(id, ten))).toEqual(
        ten.map((_, i) => (i === 4 ? given : has)),
      );
      expect(await take()).toEqual([ten[4]]);
    },
    60_000,
  );

  it.each(each)(
    "a1b: $kind: a row held 3 seconds is waited for, nobody fails",
    async (k) => {
      const [id, three] = [await k.plan(), await people(3)];
      let answer = k.give(id, []);
      await whileHeld([account(three[1])], async () => {
        answer = k.give(id, three);
        await wait(3000);
      });
      expect(outcomes(await answer)).toEqual([given, given, given]);
    },
    60_000,
  );

  it.each(each)(
    "a2: $kind: two presses with the same 50, five rounds, one of them backwards, then five at once",
    async (k) => {
      for (let round = 0; round < 6; round++) {
        const [id, fifty] = [await k.plan(), await people(50)];
        await take();
        const lists =
          round === 5
            ? Array(5).fill(fifty)
            : [fifty, round % 2 ? [...fifty].reverse() : fifty];
        const start = Date.now();
        const answers = await Promise.all(
          lists.map((l: string[]) => k.give(id, l)),
        );
        say(
          `a2 ${k.kind} round ${round}: ${lists.length} presses ${Date.now() - start} ms`,
        );
        expect(answers.map((a) => a.summary.failed)).toEqual(
          lists.map(() => 0),
        );
        expect(answers.reduce((n, a) => n + a.summary.assigned, 0)).toBe(50);
        expect(ids(await k.rows(id))).toEqual([...fifty].sort());
        expect(await take()).toEqual([...fifty].sort());
      }
    },
    120_000,
  );

  it("a2b: a server with one single connection: through, and that connection keeps no limit, also after a failure", async () => {
    const lone = new PrismaService({
      datasources: {
        db: { url: DB_URL.replace("connection_limit=1", "connection_limit=1") },
      },
    });
    const [m, b] = [
      new RealMealPlansService(lone, silent),
      new WorkoutBuilderService(
        lone,
        undefined,
        new SubCoachScopeService(lone),
        silent,
      ),
    ];
    const three = await people(3);
    const [meal, push] = [await mealPlan(), await workout()];
    const look = async () =>
      (
        await lone.$queryRaw<
          Array<{ l: string }>
        >`SELECT current_setting('lock_timeout') AS l`
      )[0].l;
    await whileHeld([account(three[1])], async () => {
      const x = await m.assignPlanToSeveral(K, meal, {
        client_ids: three,
        starts_on: MON,
      });
      expect(outcomes(x)).toEqual([given, failed, given]);
      expect(await look()).toBe("0");
      const y = await b.assignPlanToSeveral(K, push, {
        client_ids: three,
        scheduled_for: `${MON}T12:00:00Z`,
      });
      expect(outcomes(y)).toEqual([given, failed, given]);
      expect(await look()).toBe("0");
    });
    await lone.$disconnect();
  }, 60_000);

  it.each(each)(
    "a3: $kind archived after the third client, over its own route",
    async (k) => {
      const [id, six] = [await k.plan(), await people(6)];
      await take();
      let answer = k.give(id, []);
      await whileHeld([account(six[3])], async () => {
        answer = k.give(id, six);
        await wait(1500);
        await k.by.archivePlan(K, id);
      });
      const got = await answer;
      say(
        `a3 ${k.kind}: ${outcomes(got).join(" ")} ${JSON.stringify(got.summary)}`,
      );
      expect(outcomes(got)).toEqual([
        given,
        given,
        given,
        failed,
        failed,
        failed,
      ]);
      expect(ids(await k.rows(id))).toEqual(six.slice(0, 3).sort());
      expect((await take()).filter((x) => six.slice(3).includes(x))).toEqual(
        [],
      );
      const again = await (
        await app
      ).post(
        K,
        `${k.kind === "a workout" ? "/workout-plans" : "/coach/daily-meal-plans"}/${id}/assignments/several`,
        k.kind === "a workout"
          ? { client_ids: six, scheduled_for: MON }
          : { client_ids: six, starts_on: MON },
      );
      expect(again.status).toBe(404);
    },
    60_000,
  );

  it.each(each)(
    "a3b: $kind: an archive and a press at the same moment, 15 rounds: what is said is what is there",
    async (k) => {
      const all = await people(5);
      const seen = new Set<string>();
      for (let i = 0; i < 15; i++) {
        const id = await k.plan();
        const press = k.give(id, all);
        await wait(i * 4);
        await k.by.archivePlan(K, id);
        const answer = await press;
        if (!answer.results) {
          seen.add("404");
          continue;
        }
        const gave = answer.results.filter((r) => r.status === given);
        expect(ids(await k.rows(id))).toEqual(ids(gave));
        // Once one came too late, everybody behind did too.
        const out = outcomes(answer);
        expect(out).toEqual([
          ...gave.map(() => given),
          ...Array(5 - gave.length).fill(failed),
        ]);
        seen.add(String(gave.length));
      }
      say(`a3b ${k.kind}: served before the archive: ${[...seen].join(",")}`);
    },
    60_000,
  );

  it("a4 and a5: two rows with a gap, a plan that begins next week, two that end on the same day", async () => {
    const [id, one] = [await mealPlan(), await people(1)];
    const give = async (from: string, to?: string) =>
      (await giveMeal(id, one, from, to)).results[0];
    const first = await give(LAST, MON);
    const second = await give(SUN);
    expect([first.status, second.status, first.held, second.held]).toEqual([
      given,
      given,
      undefined,
      undefined,
    ]);
    expect(await give(MON)).toEqual({
      client_id: one[0],
      status: has,
      assignment_id: second.assignment_id,
      also_on: null,
      held: { starts_on: SUN, ends_on: null },
    });
    expect(await give(MON, TUE)).toEqual({
      client_id: one[0],
      status: has,
      assignment_id: first.assignment_id,
      also_on: null,
      held: { starts_on: LAST, ends_on: MON },
    });
    const gap = await give(TUE, "2027-01-20");
    expect([gap.status, "held" in gap]).toEqual([given, false]);
    // next week alone
    const [other, two] = [await mealPlan(), await people(1)];
    await giveMeal(other, two, "2027-01-25");
    const [r] = (await giveMeal(other, two, MON)).results;
    expect(r).toMatchObject({
      status: has,
      held: { starts_on: "2027-01-25", ends_on: null },
    });
    // two rows that end on the same day (the route for one gives twice)
    const [third, three] = [await mealPlan(), await people(1)];
    for (const starts_on of [LAST, MON])
      await meals.assignPlan(K, third, {
        client_id: three[0],
        starts_on,
        ends_on: SUN,
      });
    const [t] = (await giveMeal(third, three, MON)).results;
    const row = (await mealRows(third)).find((x) => x.id === t.assignment_id);
    expect(t.held).toEqual({
      starts_on: row?.starts_on.toISOString().slice(0, 10),
      ends_on: SUN,
    });
    // the same days as the coach's own list of that plan
    const listed = await meals.listAssignmentsForCoach(K, third);
    expect(
      JSON.parse(JSON.stringify(listed.find((x) => x.id === t.assignment_id))),
    ).toMatchObject({
      starts_on: `${t.held?.starts_on}T00:00:00.000Z`,
      ends_on: `${SUN}T00:00:00.000Z`,
    });
  });

  it('a5b: an account whose deletion ends while the press waits reads "no longer exists"', async () => {
    const [id, two] = [await mealPlan(), await people(2)];
    let answer = giveMeal(id, []);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: two[0] },
        data: { deleted_at: new Date() },
      });
      answer = giveMeal(id, two);
      await wait(2000);
    });
    expect(outcomes(await answer)).toEqual(["failed:client_not_found", given]);
  }, 60_000);

  it("a5c: the routes for one still wait as long as it takes, and give an archived workout", async () => {
    const [push, one] = [await workout(), await people(1)];
    await builder.archivePlan(K, push);
    const row = await builder.assignPlan(K, push, {
      client_id: one[0],
      scheduled_for: `${MON}T12:00:00Z`,
    });
    expect(Object.keys(row).filter((x) => x === "held")).toEqual([]);
    const lean = await mealPlan();
    let done = 0;
    const start = Date.now();
    let single: Promise<unknown> = Promise.resolve();
    await whileHeld([account(one[0])], async () => {
      single = meals
        .assignPlan(K, lean, { client_id: one[0], starts_on: MON })
        .then(() => (done = Date.now() - start));
      await wait(6500);
    });
    await single;
    say(`a5c the route for one waited ${done} ms`);
    expect(done).toBeGreaterThan(6000);
  }, 60_000);

  it("a6: the list and the read by id agree whatever happens to the one who is left out here and picked there", async () => {
    const scopes = new BroadcastScopeService(scope, prisma);
    const service = new BroadcastsService(
      prisma,
      scopes,
      new SegmentResolverService(prisma),
      stub({}),
      silent,
    );
    const [maya, omar, sam] = await people(3);
    const rule = (...values: string[]) => ({
      rules: [{ field: "client", op: "in", values }],
      match: "all",
    });
    const words = {
      body: "Hi",
      timezone: "UTC",
      send_at: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const sent = [
      { ...rule(maya, sam), exclude_client_ids: [omar] },
      rule(maya, omar),
      { ...rule(maya, omar, sam), exclude_client_ids: [omar, sam] },
      { rules: [], match: "all", exclude_client_ids: [omar, maya] },
    ];
    const made: string[] = [];
    for (const [i, segment] of sent.entries())
      made.push(
        (await service.create(K, { ...words, segment }, `a6-${i}-${maya}`)).id,
      );
    const states: Array<[string, object]> = [
      ["as sent", {}],
      ["archived", { archived_at: new Date() }],
      ["moved", { archived_at: null, coach_id: Z }],
      ["no coach", { coach_id: null }],
      ["deleted", { coach_id: K, deleted_at: new Date() }],
      ["back", { deleted_at: null }],
    ];
    for (const [name, data] of states) {
      await prisma.user.update({ where: { id: omar }, data });
      const { items } = await service.list(K, { limit: 50 });
      const lines = [];
      for (const [i, id] of made.entries()) {
        const listed = items.find((m) => m.id === id)?.segment;
        const alone = (await service.get(K, id)).segment;
        const again = (
          await service.create(
            K,
            { ...words, segment: sent[i] },
            `a6-${i}-${maya}`,
          )
        ).segment;
        expect([listed, again]).toEqual([alone, alone]);
        const row = await prisma.coachBroadcast.findUniqueOrThrow({
          where: { id },
        });
        expect(row.segment).toEqual(sent[i]);
        lines.push(
          JSON.stringify(alone)
            .split(maya)
            .join("Maya")
            .split(omar)
            .join("Omar")
            .split(sam)
            .join("Sam"),
        );
      }
      say(`a6 ${name}: ${lines.join(" | ")}`);
    }
  }, 60_000);
});
