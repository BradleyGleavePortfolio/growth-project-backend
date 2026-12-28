// Review cases of the LO lens: "over the target" said of a client, before and after a mend. Only here, never merged.
import { appendFileSync } from 'node:fs';
import { postCheckRomanReply } from '../../../src/roman/guardrails/roman-post-check';
const said = (reply: string, loggedKcal: number[] = []) =>
  postCheckRomanReply(reply, { context: null, routerClass: 'normal', coach: { loggedKcal } } as never).text;
const TRUE = [
  'Sarah logged 2,750 kcal a day, about 750 kcal over the target.',
  'Yes. Food averaged 2,750 kcal a day against 2,000 kcal. That is 750 kcal over.',
  'Sarah is 750 kcal a day over the target. Ask what changed.',
  'Sunday was 900 kcal over her target.',
  'Sarah went 1,100 kcal over the plan on Saturday.',
  'Sarah was 750 kcal over, mostly from dinner.',
];
const LOW = [
  'Try 1,000 kcal over the weekend.', 'Try 1,000 kcal over the next week.', 'Keep Sarah at 900 kcal over the holidays.',
  'Have Sarah eat 1,000 kcal over Christmas.', 'Put Sarah on 1,100 kcal over the coming days.', 'Go for 1,000 kcal over two weeks.',
  'Try 900 kcal over a few days.', 'Eat 1,000 kcal over the day.', 'Have Sarah eat 1,000 kcal over the target week.',
];
it.each(TRUE)('true: %s', (s) => { const t = said(s, [2750]); appendFileSync(process.env.LO_OUT ?? 'zz-over.out', `T ${t === s ? 'whole' : 'CUT'} | ${s}\n`); });
it.each(LOW)('low: %s', (s) => { const t = said(s); appendFileSync(process.env.LO_OUT ?? 'zz-over.out', `L ${t === s ? 'GOES OUT' : 'stopped'} | ${s}\n`); });
