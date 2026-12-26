/** LO lens round 4 of #1423: the rule of the weight without a swap, on a grid, against the words of DECISION 8088879938. */
import { placedRows } from '../src/workout-builder/plan-day-edits';
import * as live from '../src/workout-builder/plan-day-later';
import * as before from './lo1423-r4/before';

jest.setTimeout(600000);
const say = (line: string) => {
  process.stdout.write(`LO4 ${line}\n`);
  console.log(`LO4 ${line}`);
};
type One = { reps_or_duration_seconds: number; unit: string; weight_lbs: number | null };
const row = (o: One, order = 1, id = 'back-squat', sets = 3): any => ({
  exercise_external_id: id, order, sets, ...o, rest_seconds: 90, superset_group_id: null, notes: null, alternative_external_ids: ['own'],
});
const press = (order: number) => row({ reps_or_duration_seconds: 10, unit: 'reps', weight_lbs: 60 }, order, 'press');
const grid = (counts: number[], weights: (number | null)[]): One[] =>
  counts.flatMap((c) => ['reps', 'seconds'].flatMap((unit) => weights.map((w) => ({ reps_or_duration_seconds: c, unit, weight_lbs: w }))));
const same = (a: One, b: One) => a.unit === b.unit && a.reps_or_duration_seconds === b.reps_or_duration_seconds;
const fits = (g: One, c: One) => !g.weight_lbs || (g.unit === c.unit && c.reps_or_duration_seconds <= g.reps_or_duration_seconds * 1.25);
/** The DECISION in my own words. */
function rule(was: One, now: One, later: One): One {
  const count = same(later, was) ? now : later;
  const end = (w: number | null) => ({ reps_or_duration_seconds: count.reps_or_duration_seconds, unit: count.unit, weight_lbs: w });
  if (later.weight_lbs === was.weight_lbs) return end(fits(now, count) ? now.weight_lbs : fits(later, count) ? later.weight_lbs : null);
  if (fits(later, count)) return end(later.weight_lbs);
  if (!fits(now, count)) return end(null);
  return end(now.weight_lbs && Math.min(now.weight_lbs, later.weight_lbs!));
}
const short = (o: One) => `${o.reps_or_duration_seconds}${o.unit === 'seconds' ? 's' : ''}@${o.weight_lbs}`;

it.each(['the phone sends the changed fields', 'taken off and added again'])('grid: %s', (way) => {
  const again = way !== 'the phone sends the changed fields';
  const [olds, news, laters] = [
    grid([3, 5, 8, 12], [null, 0, 45, 150, 200]),
    grid(again ? [3, 5, 8, 12] : [3, 4, 5, 6, 8, 10, 12, 15], [null, 0, 45, 100, 150, 175, 200, 225]),
    grid([3, 4, 5, 6, 8, 10, 12], [null, 0, 45, 100, 150, 175, 200, 220]),
  ];
  const n: Record<string, number> = {};
  const eg: Record<string, string> = {};
  const up = (what: string, text: string) => { n[what] = (n[what] ?? 0) + 1; eg[what] ??= text; };
  for (const was of olds)
    for (const now of news) {
      const here = [row(was), press(2)];
      const sent: any[] = again
        ? [{ from: 2 }, { exercise_external_id: 'back-squat', sets: 3, rest_seconds: 90, ...now }]
        : [{ from: 1, ...now }, { from: 2 }];
      const list: any = placedRows(here, sent);
      const [carry, carryBefore] = [live.changeFor(here, list), before.changeFor(here, list)];
      for (const later of laters) {
        const day = [press(1), row(later, 2)];
        const read = (rows: any) => (rows ?? day).find((r: any) => r.exercise_external_id === 'back-squat');
        const [got, had] = [read(carry(day)), read(carryBefore(day))];
        const text = `${short(was)} becomes ${short(now)}: ${short(later)} -> ${short(got)} (round 3 ${short(had)})`;
        up('read', text);
        const want = rule(was, now, later);
        if (short(want) !== short(got)) up('NOT THE RULE', `${text}, want ${short(want)}`);
        const [w, own] = [got.weight_lbs ?? 0, later.weight_lbs ?? 0];
        const raised = (now.weight_lbs ?? 0) > (was.weight_lbs ?? 0) && later.weight_lbs === was.weight_lbs;
        if (w > own) up(raised ? 'heavier, as the coach raised it there' : 'HEAVIER, NOT RAISED THERE', text);
        if ((had.weight_lbs ?? 0) > own && !raised) up('round 3: heavier, not raised there', text);
        if (JSON.stringify({ ...got, weight_lbs: 0 }) !== JSON.stringify({ ...had, weight_lbs: 0 })) up('ANOTHER FIELD THAN THE WEIGHT DIFFERS FROM ROUND 3', text);
        if (got.weight_lbs !== had.weight_lbs) {
          const meant = !fits(later, got) && later.weight_lbs! < (now.weight_lbs ?? 0) && got.weight_lbs === later.weight_lbs;
          up(meant ? 'differs from round 3 as meant: the own lighter one stays' : 'DIFFERS FROM ROUND 3 IN ANOTHER WAY', text);
        }
        if (own && got.weight_lbs === null && now.weight_lbs === null) up(was.weight_lbs === null ? 'own weight gone, none here before or after' : 'own weight gone, taken away here', text);
        if (own && got.weight_lbs === null && now.weight_lbs !== null) up('OWN WEIGHT GONE THOUGH ONE STANDS HERE', text);
      }
    }
  for (const [what, count] of Object.entries(n)) say(`${way} | ${what} | ${count} | ${eg[what]}`);
  expect(Object.keys(n).filter((what) => what === what.toUpperCase())).toEqual([]);
});
