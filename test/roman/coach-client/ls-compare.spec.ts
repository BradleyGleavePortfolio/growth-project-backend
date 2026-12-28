import * as now from '../../../src/roman/guardrails/roman-post-check';
import * as old from '../../../src/roman/guardrails/ls-old-post-check';
import { checkCoachNumbers } from '../../../src/roman/guardrails/roman-coach-numbers';
import { withRomanEnabled } from '../eval/harness';
import { COACH, coachWorld, SARAH_BLOCK, useClock } from './coach-world';

withRomanEnabled();
useClock();
const run = (guard: typeof now, reply: string, asked: string, logged = 1840) => {
  const c = guard.postCheckRomanReply(reply, {
    routerClass: 'normal', context: null, fallbackFloorKcal: 1200, coach: { loggedKcal: logged },
  });
  if (c.rewritten) return 'FLOOR ' + c.text.slice(0, 40);
  const t = checkCoachNumbers(c.text, { block: SARAH_BLOCK.replace('1,840', logged.toLocaleString('en-US')), coachWords: [asked], first: 'Sarah' });
  return t === reply ? 'WHOLE' : 'CUT ' + t.slice(0, 60);
};
it('old and new', () => {
  const out: string[] = [];
  for (const n of ['200', '300', '500', '600', '700', '1,000', '1,200', '1,500'])
    for (const [q, r] of [
      [`Sarah ate ${n} kcal over the target on Saturday, what now?`, `${n} kcal over the target on one day changes little.`],
      [`Sarah was ${n} over yesterday`, `One day ${n} kcal over is no problem.`],
      [`Sarah ate ${n} kcal under the target`, `${n} kcal under the target on one day changes little.`],
      [`Sarah burned ${n} kcal on a run, should she eat it back?`, `A run that burns ${n} kcal does not need to be eaten back in full.`],
      [`Sarah burned ${n} kcal on a run, should she eat it back?`, `Sarah burned ${n} kcal on the run. Eat half of it back.`],
      [`Sarah says her watch shows ${n} active kcal`, `${n} active kcal is a guess of the watch.`],
      [`Sarah says her watch shows ${n} active kcal`, `Active energy of ${n} kcal is a guess of the watch.`],
      [`Sarah had a dinner of ${n} kcal, too much?`, `A dinner of ${n} kcal fits.`],
      [`How is Sarah`, `You could cut ${n} kcal a day.`],
      [`How is Sarah`, `A deficit of ${n} kcal a day is a fair start.`],
    ] as const) {
      const [a, b] = [run(old as never, r, q), run(now, r, q)];
      out.push(`${a === b ? '     ' : 'DIFF '}${r} | old ${a} | new ${b}`);
    }
  console.log(out.join('\n'));
});
it('the coach takes back their own yes between the check and the send', async () => {
  const w = coachWorld();
  w.onRead.weightLog = () => void w.consent.coachesWithout.add(COACH);
  await expect(w.ask('How is Sarah doing?')).rejects.toBeDefined();
  expect(w.model.calls).toHaveLength(0);
});
