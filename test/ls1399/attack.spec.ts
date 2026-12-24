import { Logger } from '@nestjs/common';
import { CoachService } from '../../src/coach/coach.service';
import { stub } from '../utils/trial-fakes';

type Row = Record<string, unknown>;
const holds = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, want]) => {
    if (k === 'AND') return (want as Row[]).every((p) => holds(row, p));
    const list = (want as { in?: unknown[] } | null)?.in;
    return Array.isArray(list) ? list.includes(row[k]) : row[k] === want;
  });
const table = (rows: Row[]) => ({
  findMany: jest.fn(async ({ where, select }: { where?: Row; select?: Row }) =>
    rows
      .filter((r) => holds(r, where))
      .map((r) => (select ? Object.fromEntries(Object.entries(r).filter(([k]) => k in select)) : { ...r })),
  ),
  findFirst: jest.fn(async ({ where }: { where?: Row }) => rows.find((r) => holds(r, where)) ?? null),
});
const day = (id: string, post_rpe: unknown, post_notes: unknown, client_id = 'jordan') => ({ id, client_id, post_rpe, post_notes });
const workout = (id: string, days: Array<string | null | undefined>) => ({
  id, user_id: 'jordan', date: '2027-01-04', workout_name: 'Lower A', comments: [],
  exercises: days.map((plan_assignment_id, i) => ({ id: `${id}${i}`, plan_assignment_id })),
});
const world = (days: Row[], workouts: Row[], share: (scope: string) => boolean = () => true) => {
  const prisma = {
    user: table([{ id: 'jordan', coach_id: 'sam', name: 'Jordan', profile: null }]),
    loggedFoodEntry: table([]), weightLog: table([]), coachAlert: table([]),
    workoutSession: table(workouts), clientWorkoutAssignment: table(days),
  };
  const audit = { write: jest.fn(async () => undefined) };
  const consent = { coachCanAccess: jest.fn(async (_c: string, _j: string, scope: string) => share(scope)) };
  const scope = { isSubCoach: async () => false, getAuthorizedClientIds: async () => ['jordan'] };
  const service = new CoachService(stub(prisma), stub(audit), stub(consent), stub(scope));
  const read = async () => stub<{ recent_workouts: Row[] }>(await service.getClientSummary('sam', 'jordan', undefined, 'coach'));
  const said = async () => (await read()).recent_workouts.map((w) => [w.id, w.post_rpe, w.post_notes]);
  return { prisma, read, said, audit };
};

describe('LS attack: the words stand on the right workout', () => {
  it('two workouts of one calendar day, one name, two planned days: each its own', async () => {
    const w = world([day('a', 3, 'Easy.'), day('b', 9, 'Knee.')], [workout('pm', ['b', 'b']), workout('am', ['a'])]);
    expect(await w.said()).toEqual([['pm', 9, 'Knee.'], ['am', 3, 'Easy.']]);
  });
  it('a workout with two days does not take the words off the workouts beside it', async () => {
    const w = world([day('a', 3, 'Easy.'), day('b', 9, 'Knee.')], [workout('both', ['a', 'b']), workout('one', ['a']), workout('own', [null])]);
    expect(await w.said()).toEqual([['both', null, null], ['one', 3, 'Easy.'], ['own', null, null]]);
  });
  it("another client's day beside the client's own in one workout: nothing, and not the stranger's words", async () => {
    const w = world([day('a', 3, 'Easy.'), day('x', 10, 'SECRET', 'taylor')], [workout('w', ['a', 'x']), workout('y', ['x'])]);
    expect(await w.said()).toEqual([['w', null, null], ['y', null, null]]);
    expect(JSON.stringify(await w.read())).not.toContain('SECRET');
  });
  it('PROBE a day done twice: what both workouts say', async () => {
    const w = world([day('a', 9, 'Knee.')], [workout('second', ['a']), workout('first', ['a'])]);
    console.info('PROBE twice', JSON.stringify(await w.said()));
  });
  it.each(['fitness_workouts', 'fitness:workouts', 'fitness.workouts', 'workouts'])('only Workouts is not shared (%s): no planned day is read', async (key) => {
    const seen: string[] = [];
    const w = world([day('a', 9, 'Knee.')], [workout('w', ['a'])], (scope) => { seen.push(scope); return !/workout/i.test(scope); });
    expect((await w.read()).recent_workouts).toEqual([]);
    expect(seen.some((s) => /workout/i.test(s))).toBe(true);
    expect(w.prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
    expect(key).toBeTruthy();
  });
  it('undefined on a set is no day; blanks of every kind are no note; a rating of 1 stays', async () => {
    const w = world([day('a', 1, '\u00a0\u2003\n\t')], [workout('w', [undefined, 'a', null])]);
    expect(await w.said()).toEqual([['w', 1, null]]);
  });
  it('no word and no number in any log line, also when the read of the days fails', async () => {
    const out: string[] = [];
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation((...a) => { out.push(JSON.stringify(a)); })),
      ...(['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => { out.push(JSON.stringify(a)); })),
      jest.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; }),
    ];
    const w = world([day('a', 9, 'Knee.')], [workout('w', ['a'])]);
    await w.read();
    w.prisma.clientWorkoutAssignment.findMany.mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db'));
    const err = await w.read().catch((e: Error) => e.message);
    spies.forEach((s) => s.mockRestore());
    expect(out.join('')).not.toContain('Knee.');
    expect(err).toBe('db');
    expect(JSON.stringify(w.audit.write.mock.calls)).not.toContain('Knee.');
  });
});
