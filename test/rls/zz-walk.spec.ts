/** Throwaway: the walk of a coach over six weeks, 200 long days in one save, and saves over the same days at once. */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const url = liveTestDatabaseUrl().replace('connection_limit=1', 'connection_limit=8');
const prisma = new PrismaService({ datasources: { db: { url } } });
const audit = new AuditService(prisma);
const builder = new WorkoutBuilderService(prisma, undefined, new SubCoachScopeService(prisma));
const plan = new PlanDaysService(prisma, builder, audit);
const KIM = randomUUID();
const caller = { id: KIM, role: 'coach' };
const none = { ip: null, userAgent: null };
const say = (line: string) => process.stdout.write(`WALK|${line}\n`);
const person = async (coach_id: string | null, id: string = randomUUID()) => {
  const role = id === KIM ? ('coach' as const) : ('student' as const);
  await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
  return id;
};
const ex = (order: number, id: string, sets: number, count: number, over: object = {}) => ({ order, exercise_external_id: id, sets, reps_or_duration_seconds: count, rest_seconds: 90, ...over });
const program = async (clientId: string, weeks: number, perWeek: number, rows: (week: number, day: number) => object[]) => {
  const { id: masterProgramId } = await prisma.workoutProgram.create({ data: { coach_id: KIM, owner_user_id: KIM, name: 'Strength base', weeks, days_per_week: perWeek } });
  for (let n = 0; n < weeks * perWeek; n++) {
    const at = { week_index: Math.floor(n / perWeek), day_index: perWeek === 2 ? (n % 2 ? 4 : 1) : n % perWeek };
    await prisma.workoutPlan.create({ data: { coach_id: KIM, name: n % 2 ? 'Lower B' : 'Lower A', type: 'strength', is_template: true, program_id: masterProgramId, ...at, exercises: { create: rows(at.week_index, n % perWeek) as any } } });
  }
  const monday = new Date(Date.now() + 7 * 86_400_000);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  await new ProgramDeliveryService(prisma).deliver({ masterProgramId, clientId, source: 'bulk_assign', startAt: monday, tenantCoachId: KIM, actingUserId: KIM, authorKind: 'coach', deliveryKey: randomUUID() });
};
const text = (e: any) => `${e.exercise_external_id} ${e.sets}x${e.reps_or_duration_seconds}${e.unit === 'seconds' ? 's' : ''}${e.weight_lbs === null ? '' : ` @${e.weight_lbs}`}${e.superset_group_id ? ' (superset)' : ''}${e.notes ? ` "${e.notes}"` : ''}`;
beforeAll(() => person(null, KIM));
afterAll(() => prisma.$disconnect());

it('six weeks, Tuesday and Friday', async () => {
  const ana = await person(KIM);
  await program(ana, 6, 2, (week, day) =>
    day === 0
      ? [ex(1, 'seed:legs-001', week < 4 ? 4 : 5, 8 - (week >> 1), { weight_lbs: 135 + 10 * week, notes: 'Slow down' }), ex(2, 'seed:push-003', 3, 8 + week), ex(3, 'seed:core-001', 3, 30, { unit: 'seconds' })]
      : [ex(1, 'seed:push-003', 3, 10), ex(2, 'back-squat', 3, 12, { superset_group_id: 'g' }), ex(3, 'seed:pull-003', 3, 12, { superset_group_id: 'g' })],
  );
  const weeks = async () => {
    const { ahead } = await plan.readWeek(caller, ana, undefined, none);
    const days: any[] = [];
    for (const { id, day } of ahead) days.push((await plan.readWeek(caller, ana, day, none)).days.find((d) => d.id === id));
    return days;
  };
  const show = (days: any[], title: string) => days.forEach((d, i) => [0, 1, 2, 3, 6, 7, 10, 11].includes(i) && say(`${title}|week ${(i >> 1) + 1} ${i % 2 ? 'Fri' : 'Tue'}|${d.exercises.map(text).join('; ')}`));
  const before = await weeks();
  show(before, 'before');
  const [first, ...rest] = before;
  const save = (day: any, exercises: object[], also: any[]) => plan.saveDay(caller, ana, day.id, { version: day.version, exercises, also: also.map((d) => d.id) } as any, randomUUID(), none);
  const [squat, push, plank] = first.exercises;
  const out = await save(first, [{ from: squat.order, exercise_external_id: 'seed:legs-010', notes: 'Easy on the knee' }, { from: push.order }, { from: plank.order }], rest);
  say(`swap|changed ${out.changed.length}|stayed ${out.stayed.length}`);
  const swapped = await weeks();
  show(swapped, 'after the swap');
  const tuesdays = swapped.filter((_d, i) => i % 2 === 0 && i > 0);
  const [press, p, c] = swapped[0].exercises;
  const more = await save(swapped[0], [{ from: press.order, sets: 5 }, { from: p.order }, { from: c.order }, { exercise_external_id: 'seed:arms-001', sets: 2, reps_or_duration_seconds: 12, unit: 'reps', rest_seconds: 60 }], tuesdays);
  say(`sets and one more, Tuesdays|changed ${more.changed.length}|stayed ${more.stayed.length}`);
  show(await weeks(), 'after both');
}, 60_000);

it('200 later days of 12 exercises, each with 30 versions kept', async () => {
  const bea = await person(KIM);
  const ids = ['seed:legs-001', 'seed:push-003', 'seed:pull-003', 'seed:core-001', 'seed:arms-001', 'seed:push-009', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6'];
  await program(bea, 29, 7, () => ids.map((id, i) => ex(i + 1, id, 3, 10, { notes: 'A note of the coach, as long as notes are' })));
  const { ahead } = await plan.readWeek(caller, bea, undefined, none);
  const [id, ...also] = [...ahead.map((d) => d.id)];
  const day = async () => (await plan.readWeek(caller, bea, ahead[0].day, none)).days.find((d) => d.id === id)!;
  const times: number[] = [];
  for (let n = 0; n < 32; n++) {
    const { version, exercises } = await day();
    const sent = { version, exercises: exercises.map((e: any, i: number) => ({ from: e.order, ...(i === 0 ? { sets: 4 + (n % 5) } : {}) })), also };
    const t = Date.now();
    const out = await plan.saveDay(caller, bea, id, sent as any, randomUUID(), none);
    times.push(Date.now() - t);
    expect(out.changed.length).toBe(200);
  }
  say(`200 days, 12 exercises: first ${times[0]} ms, with 30 versions ${times[31]} ms`);
}, 300_000);

it('two saves over the same days at once, each from another day: no ring, both answered', async () => {
  const cy = await person(KIM);
  await program(cy, 6, 2, () => [ex(1, 'seed:legs-001', 3, 10), ex(2, 'seed:push-003', 3, 10)]);
  const { ahead } = await plan.readWeek(caller, cy, undefined, none);
  const ids = ahead.map((d) => d.id);
  const statuses: unknown[] = [];
  for (let n = 0; n < 15; n++) {
    const read = async (i: number) => (await plan.readWeek(caller, cy, ahead[i].day, none)).days.find((d) => d.id === ids[i])!;
    const [a, b] = [await read(0), await read(11)];
    const save = (d: any, i: number) => {
      const [x, y] = d.exercises;
      const exercises = i ? [{ from: x.order, sets: 4 + (n % 3) }, { from: y.order }] : [{ from: x.order }, { from: y.order, rest_seconds: 60 + n }];
      const also = ids.filter((o) => o !== d.id);
      return plan.saveDay(caller, cy, d.id, { version: d.version, exercises, also: i ? also.reverse() : also } as any, randomUUID(), none).then(() => 200, (e) => e.status ?? e.message);
    };
    statuses.push(...(await Promise.all([save(a, 0), save(b, 1)])));
  }
  say(`at once|${JSON.stringify([...new Set(statuses)])}`);
  expect(statuses.every((s) => s === 200 || s === 409)).toBe(true);
}, 60_000);
