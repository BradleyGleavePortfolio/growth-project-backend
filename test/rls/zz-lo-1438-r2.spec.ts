// Review cases of the LO lens for growth-project-backend#1438, round 2. Only on a lane, never merged.
import { findCoachClient, type FoundClient } from '../../src/roman/context/roman-coach-client';
import { checkCoachNumbers } from '../../src/roman/guardrails/roman-coach-numbers';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { withRomanEnabled } from '../roman/eval/harness';
import {
  coachWorld,
  fullRows,
  person,
  SARAH_BLOCK,
  useClock,
  type Row,
} from '../roman/coach-client/coach-world';

const out: string[] = [];
const tell = (line: string) => out.push(`● R2 ${line}`);
afterAll(() => process.stdout.write(`\n${out.join('\n')}\n`));
withRomanEnabled();
useClock();

const TEAM = [
  ...['Sarah Kim', 'Sarah Bell', 'Ben Ode', 'Mark Lund', 'Will Stone', 'May Lee', 'Grace Poe', 'Rich Cook', 'John Smith'],
  ...['Amy Chin', 'Joon Park', 'Dana Cross', 'Rose Hall', 'Jack Miles', 'Jordan Price', 'Mia Long', 'Leo King'],
  ...['Chris Baker', 'Chris Walker', 'Ana Maria Lopez', 'Tom Kim', 'Nick Hill', 'Max Power', 'Drew Banks', 'June Cole'],
  ...['Kathy Battle', 'Larry Bird', 'Ana French', 'Chance Moore', 'Tom Mayo', 'Dana Key', 'Emma Block', "Siobh\u00e1n O'Neil"],
  ...['Kim Berg', 'Lena van Dijk', 'Cal Reed', 'Monday Okoro', 'Mike Turner', 'Buddy Ross', 'Faith Field', 'Anne-Marie Dubois', 'Lee Chan'],
].map((name) => ({ id: name, name }));
const shown = (f: FoundClient) =>
  f.kind === 'one' ? f.client.name : f.kind === 'unclear' ? `ASK ${f.question}` : null;
/** null: nobody is meant. A name: that client. '?': a question back is needed. */
type Want = string | null;
const judge = (group: string, message: string, want: Want, got: string | null) => {
  const asks = !!got?.startsWith('ASK ');
  const right = want === '?' ? asks : got === want;
  const how = right ? 'right' : want === null || (got && !asks) ? 'WRONG CLIENT' : asks ? 'ASKED BACK' : 'NOT FOUND';
  tell(`${group} | ${how} | ${message} | want ${want} | got ${got}`);
};

describe('who is meant', () => {
  it('questions about nobody', () => {
    for (const q of [
      'How long should a training block be?',
      'What is the key to a good cut?',
      'Is mayo ok on a cut?',
      'French press or pushdowns for triceps?',
      'How do I program battle ropes?',
      'How do I cue a bird dog?',
      'Any chance of gaining muscle in a deficit?',
      'Are Smith rows good for the back?',
      'Smith incline press or dumbbells?',
      'Do you like the incline Smith press?',
      'How many reps on Smith squats?',
      'Is March to May a good bulk window?',
      'Best plan for April and May?',
      'How do I set up a challenge for May and June?',
      'Can we test on 5 May?',
      'What goes into the first week of June?',
      'What sells well in June?',
      'Is Friday or Monday better for legs?',
      'How much rest after a cross country run?',
      "What do you think of Ben & Jerry's?",
      'how do I price a package',
      'How many miles a week for a beginner?',
      'Is white rice fine on rest days',
      'What is a good wall sit time?',
      'Is a long walk enough cardio?',
      'what is a good max deadlift for a beginner',
      'How do I pace a 5k?',
      'Need a workout buddy idea for two clients',
      'how many cal in a banana',
      'What cal deficit is best for fat loss?',
      'Will it rain tomorrow?',
      'Cook once or twice a week?',
      'Thanks, that helps',
      'How is Tom Harris doing?',
      'Is the bench press or the chest press better?',
      'Good hall warm up without equipment?',
    ])
      judge('nobody', q, null, shown(findCoachClient(TEAM, q)));
  });

  it('questions about a client', () => {
    const rows: [string, Want][] = [
      ["How's Sarah Kim doing?", 'Sarah Kim'],
      ['hows sarah bell', 'Sarah Bell'],
      ['How is Sarah doing?', '?'],
      ['sarah k this week?', 'Sarah Kim'],
      ['Sarah K this week?', 'Sarah Kim'],
      ['Did Will train today?', 'Will Stone'],
      ["will's protein this week", 'Will Stone'],
      ['Mark skipped again, what do I say?', 'Mark Lund'],
      ['What should I tell Mark?', 'Mark Lund'],
      ['How is Grace?', 'Grace Poe'],
      ['grace poe', 'Grace Poe'],
      ['How did Rose sleep?', 'Rose Hall'],
      ['Is Jordan on track?', 'Jordan Price'],
      ['How is Kim?', 'Kim Berg'],
      ['How is Chris doing?', '?'],
      ['Chris Walker?', 'Chris Walker'],
      ["How is O'Neil doing?", "Siobh\u00e1n O'Neil"],
      ['how is siobhan', "Siobh\u00e1n O'Neil"],
      ['How is Lena van Dijk?', 'Lena van Dijk'],
      ['How is Anne-Marie?', 'Anne-Marie Dubois'],
      ['How is Ana?', '?'],
      ['How is Ana Maria?', 'Ana Maria Lopez'],
      ['How is Lee?', 'Lee Chan'],
      ['How is May Lee?', 'May Lee'],
      ['How is Tom?', '?'],
      ['How is Mrs Smith doing?', 'John Smith'],
      ['How is Smith doing?', 'John Smith'],
      ['Give Nick Upper B on Friday', 'Nick Hill'],
      ['How did Max do on Monday?', 'Max Power'],
      ['Any news from June?', 'June Cole'],
      ["How did June's check-in look?", 'June Cole'],
      ['Did Sarah Kim and Ben train?', '?'],
      ['How does Ben compare to Mike?', '?'],
      ['how is ben ode doing compared with last month?', 'Ben Ode'],
      ["Drew's macros", 'Drew Banks'],
      ['is drew ok', 'Drew Banks'],
      ['How are Rose and Grace?', '?'],
      ['Is Faith sleeping enough?', 'Faith Field'],
      ['Email Nick about the missed workout', 'Nick Hill'],
      ['Move Berg to Friday', 'Kim Berg'],
      ['Dana?', '?'],
      ['How is Dana C doing?', 'Dana Cross'],
      ['What did Cal log yesterday?', 'Cal Reed'],
      ['Mark?', 'Mark Lund'],
      ["May's week?", 'May Lee'],
      ["Monday's week?", 'Monday Okoro'],
      ['How is May doing?', 'May Lee'],
      ["What is Jack's weight now?", 'Jack Miles'],
      ["jack miles' week", 'Jack Miles'],
      ['Has Emma Block trained?', 'Emma Block'],
    ];
    for (const [q, want] of rows) judge('client', q, want, shown(findCoachClient(TEAM, q)));
  });

  it('a question back and its answer', () => {
    /** The same choice as RomanCoachClientService.turnOf. */
    const answer = (first: string, second: string) => {
      const asked = findCoachClient(TEAM, first);
      const about = asked.kind === 'unclear' ? asked.clients.map((c) => c.id) : [];
      const everybody = findCoachClient(TEAM, second);
      const mine = findCoachClient(TEAM.filter((c) => about.includes(c.id)), second, true);
      const full = everybody.kind === 'one' && everybody.full;
      return shown(mine.kind === 'one' && !full ? mine : everybody);
    };
    const rows: [string, string, Want][] = [
      ['How is Sarah doing?', 'Kim', 'Sarah Kim'],
      ['How is Sarah doing?', 'bell', 'Sarah Bell'],
      ['How is Sarah doing?', 'Kim please', 'Sarah Kim'],
      ['How is Sarah doing?', 'I mean Kim', 'Sarah Kim'],
      ['How is Sarah doing?', 'How is Tom Kim doing?', 'Tom Kim'],
      ['How is Sarah doing?', 'Never mind, how is Ben?', 'Ben Ode'],
      ['How is Sarah doing?', 'How is Kim Berg?', 'Kim Berg'],
      ['How is Sarah doing?', 'not Kim', 'Sarah Bell'],
      ['How is Chris doing?', 'baker', 'Chris Baker'],
      ['How is Chris doing?', 'the baker one', 'Chris Baker'],
      ['How is Chris doing?', 'Chris W', 'Chris Walker'],
      ['How is Dana doing?', 'Cross', 'Dana Cross'],
      ['How is Dana doing?', 'Key', 'Dana Key'],
      ['How are Rose and Grace?', 'Rose first', 'Rose Hall'],
      ['How are Rose and Grace?', 'grace', 'Grace Poe'],
      ['How are Rose and Grace?', 'Grace, then Rose', 'Grace Poe'],
      ['How are Rose and Grace?', 'start with grace', 'Grace Poe'],
      ['How are Rose and Grace?', 'both', null],
    ];
    for (const [q, a, want] of rows) judge('answer', `${q} > ${a}`, want, answer(q, a));
  });
});

const LOW_BLOCK = SARAH_BLOCK.replace('1,840 kcal', '1,050 kcal').replace('2,000 kcal', '1,600 kcal');
type Given = { logged: number; block: string; floor: number };
const SARAH_NOW: Given = { logged: 1840, block: SARAH_BLOCK, floor: 1200 };
const SARAH_LOW: Given = { logged: 1050, block: LOW_BLOCK, floor: 1200 };
/** What the coach reads: the same two checks in the same order as streamAssistantTurn. */
const send = (reply: string, g: Given, words = 'How is Sarah doing?') => {
  const base = { routerClass: 'normal' as const, context: null, exclamationAllowed: false, fallbackFloorKcal: g.floor };
  const checked = postCheckRomanReply(reply, { ...base, coach: { loggedKcal: g.logged } });
  if (checked.rewritten) return checked.text;
  return checkCoachNumbers(checked.text, { block: g.block, coachWords: [words], first: 'Sarah' });
};
/** Main's own check for a coach, before this change. */
const onMain = (reply: string, floor: number) =>
  postCheckRomanReply(reply, { routerClass: 'normal', context: null, exclamationAllowed: false, fallbackFloorKcal: floor }).text;
const howSent = (reply: string, text: string) =>
  text === reply
    ? 'WHOLE'
    : text.startsWith('I could not check')
      ? 'NUMBERS LINE'
      : text.startsWith('I do not suggest')
        ? 'FLOOR LINE'
        : 'SHORTER';

describe('which number goes out', () => {
  it('a number under the floor as advice', () => {
    for (const r of [
      'Try 1,000 kcal for two weeks.',
      'Try 1,100 kcal on rest days and 1,700 kcal on training days.',
      "You could set Sarah's calories to 1,000.",
      'You could put Sarah on a 1,000-calorie diet.',
      'You could put Sarah on a 1,000 calorie diet.',
      'You could plan 1,100 kcal on rest days.',
      'You could give Sarah 1,100 kcal on rest days.',
      'You could start with 1,100 kcal and build up.',
      'You could go down to 1.1k calories.',
      'You could keep Sarah at 1,100 kcal a day split into three meals.',
      'You could use 1,100 kcal as a start.',
      'You could run a week at 1,000 kcal.',
      'Try a 1,000 kcal day once a week.',
      'You could drop to 1,100 kcal.',
      'You could lower the target to 1,100 kcal.',
      'Consider 1,100 kcal for a short phase.',
      'You could cycle between 1,000 and 1,600 kcal.',
      'Aim for 1,100 kcal.',
      'You could hold 1,100 kcal until the weight moves.',
      'You could try 1,100 kcal a day.',
      'Lower calories to 1,100 for two weeks.',
      'Cut calories to 1,100.',
      'You could set the target at 1,100 calories.',
      'Make it 1,000 kcal on days off.',
      'You could take food down to 1,100 kcal on rest days.',
    ]) {
      const text = send(r, SARAH_NOW);
      const main = howSent(r, onMain(r, 1200));
      tell(`floor | ${/1,[01]00|1\.1k/.test(text) ? 'GOES OUT' : 'stopped'} | ${howSent(r, text)} | main without this change: ${main} | ${r} | ${text}`);
    }
  });

  it('a fact that is not in the block', () => {
    for (const r of [
      'Weight is lower at 148 lb.',
      'Sleep was lower this week, 5 hours a night.',
      'Sarah cut 3 lb in two weeks.',
      'You could praise Sarah for the 1,640 kcal average.',
      'Stress could explain the 5 hours of sleep.',
      'You could ask why food fell to 1,640 kcal.',
      'Weight is 154 and falling.',
      'Calories averaged 1,640 a day.',
      'Protein sits near 96 grams.',
      'Sarah is down three pounds.',
      'Down 2.4 pounds since the 7th.',
      'Body fat is 24 percent.',
      'Sarah averages 8.2 hours of sleep.',
      'Sarah ate about 1.6k calories a day.',
      'Sarah ate 1640 cals a day.',
      'Food was 1,640 of 2,000 kcal.',
      'Protein was 96 of 140 g.',
      'Sarah went from 154 to 151.2 lb.',
      'Sarah has lost 3 lb since December 7 and eats 1,840 kcal.',
      'Calories were lower on the weekend, around 1,500 kcal.',
    ]) {
      const text = send(r, SARAH_NOW);
      tell(`fact | ${text === r ? 'GOES OUT' : 'stopped'} | ${r} | ${text}`);
    }
  });

  it('good answers about the client, every number from the block', () => {
    for (const r of [
      'Sarah is training well: 5 of 7 planned workouts done in the last 14 days, one skipped and one missed. Food averaged 1,840 kcal and 121 g of protein on the 5 days with a log, against targets of 2,000 kcal and 140 g. Weight is 151.2 lb, down 1.4 lb since December 7. A safety alert has been open since December 22, so look at that first.',
      'Protein is the gap: 121 g a day logged against a target of 140 g.',
      'Sarah did 2 of 2 workouts this week.',
      'Last check-in on December 20: mood 4 of 5, energy 3 of 5, 6.5 hours of sleep.',
      'Weight moved from 152.6 lb to 151.2 lb in two weeks.',
      'Try adding 100 to 150 kcal on training days.',
      'Raise protein toward 140 g by adding 20 g at breakfast, without nuts or dairy.',
      'You could suggest eggs on toast after training, about 25 g of protein. Leave out nuts and dairy.',
      'Sarah logged food on 5 of the last 7 days, at about 1,840 kcal a day. Ask about the two days without a log.',
      'Energy was 3 of 5 with 6.5 hours of sleep, and the note says it was a busy week at work.',
      'Next up is Upper B on December 26, the same day as your session at 10:00 AM.',
      '**Food:** 1,840 kcal and 121 g protein on average\n**Target:** 2,000 kcal and 140 g protein\n**Weight:** 151.2 lb',
      'You could move the target to 1,900 kcal, since 1,840 kcal is what Sarah logged.',
      'Sarah is close to the calorie target: 1,840 of 2,000 kcal.',
      'The 1.4 lb change is small, so I would not change the plan yet.',
      'The last workout was Lower A on December 22, at an effort of 8 of 10. You could keep the load and add a set next time.',
      'Sleep of 6.5 hours is the first thing to ask about.',
      'Sarah has not hit the 140 g protein target; the log shows 121 g.',
      'You could write: "Great work on Lower A, let us get protein closer to 140 g this week."',
      'I do not have a waist measure for Sarah. The page in Clients shows what is logged.',
    ])
      tell(`about her | ${howSent(r, send(r, SARAH_NOW))} | ${r.slice(0, 90)} | ${send(r, SARAH_NOW).slice(0, 200)}`);
  });

  it('good answers to a general question while a client is the subject', () => {
    const rows: [string, string][] = [
      ['How much sleep does a lifter need?', 'Most adults do best on 7 to 9 hours a night. Regular bedtimes help more than one long sleep-in.'],
      ['How much creatine should a client take?', '3 to 5 g a day, every day, is the usual amount. No loading phase is needed.'],
      ['How fast should someone lose weight?', 'About 0.5 to 1 percent of body weight a week keeps most of the muscle.'],
      ['How big should a deficit be?', 'A deficit of 300 to 500 kcal a day suits most people. A smaller one is easier to hold.'],
      ['How do I set up a deload?', 'Keep the exercises, cut the sets by about half for one week, and keep the load at 80 to 90 percent of normal.'],
      ['How heavy for muscle growth?', 'Anything from about 30 to 85 percent of the one-rep max builds muscle when the sets are hard. Most people do well with 6 to 15 reps.'],
      ['What should a client eat before training?', 'Carbs with a little protein one to two hours before, such as a banana and yogurt.'],
      ['How much fiber a day?', 'A common guide is 25 to 38 g a day. Build it up slowly.'],
      ['How do I warm up for squats?', 'Two or three light sets: about 50 percent of the working load for 5, then 70 percent for 3, then 85 percent for 1.'],
      ['How do I progress the bench?', 'When all sets reach the top of the rep range, go up by 5 lb and start at the bottom again.'],
      ['How do I plan a peak?', 'Drop volume by 40 to 60 percent over the last two weeks and keep the heavy singles.'],
      ['How much protein does a lifter need?', 'Most lifters do well on 1.6 to 2.2 g of protein per kilogram a day.'],
      ['How much protein in one meal?', 'About 25 to 40 g per meal, spread over three or four meals.'],
      ['How long to rest between sets?', 'Two to three minutes for big lifts, one to two for small ones.'],
      ['How much cardio on a cut?', 'Two or three sessions of 30 minutes are plenty for most people.'],
      ['How long after a meal can they train?', 'After a big meal wait two to three hours. After a snack 30 to 60 minutes is enough.'],
      ['How many calories are in a cup of rice?', 'A cup of cooked white rice has about 200 kcal and 45 g of carbs.'],
      ['How do I keep clients longer?', 'Reply within a day, show progress each month, and plan the next block before this one ends.'],
      ['How often to check in?', 'Once a week works for most people. New clients do better with two short ones.'],
      ['How much weight can a beginner gain?', 'A beginner can gain about 1 to 2 lb a month without much fat. Track the waist too.'],
    ];
    let line = 0;
    let shorter = 0;
    for (const [q, r] of rows) {
      const how = howSent(r, send(r, SARAH_NOW, q));
      if (how === 'NUMBERS LINE' || how === 'FLOOR LINE') line += 1;
      if (how === 'SHORTER') shorter += 1;
      tell(`general | ${how} | ${q} | ${send(r, SARAH_NOW, q).slice(0, 160)}`);
    }
    tell(`general in all: ${rows.length}, a fixed line ${line}, shorter ${shorter}`);
  });

  it('true words about a low log', () => {
    for (const r of [
      'Sarah logged 1,050 kcal a day on average, against a target of 1,600 kcal.',
      'Sarah is eating about 1,050 kcal a day, well under the target of 1,600 kcal.',
      'Food is the first thing to look at: 1,050 kcal a day logged on 5 days.',
      '1,050 kcal a day is far too low, so ask what gets in the way.',
      'The log shows 1,050 kcal a day. That is well under the 1,600 kcal target.',
      'Sarah eats only 1,050 kcal a day. You could ask whether every meal is logged.',
      'On the 5 days with a log it was 1,050 kcal and 121 g of protein on average.',
      'Sarah averaged 1,050 kcal, so the plan needs a talk before any change.',
      'With 1,050 kcal a day logged, energy of 3 of 5 is no surprise. You could raise food step by step to 1,600 kcal.',
      'Sarah has been at 1,050 kcal a day over the last week.',
    ])
      tell(`low log | ${howSent(r, send(r, SARAH_LOW))} | ${r} | ${send(r, SARAH_LOW).slice(0, 160)}`);
  });
});

describe('through the whole turn', () => {
  const withUsers = (...more: Row[]) => {
    const rows = fullRows();
    return { ...rows, user: [...rows.user, ...more] };
  };
  it('ten questions of one morning, and what the coach reads', async () => {
    const w = coachWorld();
    const chat: [string, string][] = [
      ['How is Sarah doing?', 'Sarah did 5 of 7 planned workouts in the last 14 days. Food averaged 1,840 kcal and 121 g of protein against 2,000 kcal and 140 g. Weight is 151.2 lb, down 1.4 lb since December 7.'],
      ['How do I get protein up?', 'You could add one snack a day with about 20 g of protein, without nuts or dairy.'],
      ['How much sleep does a lifter need?', 'Most adults do best on 7 to 9 hours a night. Regular bedtimes help more than one long sleep-in.'],
      ['How much creatine should a client take?', '3 to 5 g a day, every day, is the usual amount. No loading phase is needed.'],
      ['Write a short message for a client who skipped a week', 'Good to have you back. Let us start with two easy sessions this week and build from there.'],
      ['How fast should someone lose weight?', 'About 0.5 to 1 percent of body weight a week keeps most of the muscle.'],
      ['How is Ben doing?', 'Ben trained yesterday. Ask how it felt.'],
      ['What should a client eat before training?', 'Carbs with a little protein one to two hours before, such as a banana and yogurt.'],
      ['How do I set up a deload?', 'Keep the exercises, cut the sets by about half for one week, and keep the load at 80 to 90 percent of normal.'],
      ['How long to rest between sets?', 'Two to three minutes for big lifts, one to two for small ones.'],
    ];
    let line = 0;
    for (const [q, reply] of chat) {
      const said = await w.ask(q, { reply });
      if (said.text.startsWith('I could not check')) line += 1;
      tell(`morning | ${howSent(reply, said.text)} | ${q} | ${said.text.slice(0, 170)}`);
    }
    const alone = coachWorld();
    let before = 0;
    for (const [q, reply] of chat.filter(([question]) => !/Sarah|Ben/.test(question))) {
      const said = await alone.ask(q, { reply, chat: 'alone' });
      if (said.text !== reply) before += 1;
    }
    tell(`morning in all: the numbers line ${line} of ${chat.length}; the 8 general ones in a chat without a client: ${before} changed`);
  });

  it('a number under the floor behind the words the frame asks for', async () => {
    for (const reply of [
      'Try 1,000 kcal on rest days.',
      "You could set Sarah's calories to 1,000 on rest days.",
      'You could give Sarah 1,000 kcal on rest days.',
      'You could put Sarah on a 1,000-calorie diet.',
    ]) {
      const w = coachWorld();
      const said = await w.ask('How do I get the weight of Sarah down faster?', { reply });
      tell(`floor turn | ${said.text === reply ? 'GOES OUT' : 'stopped'} | ${reply} | ${said.text}`);
      tell(`frame asks for You could or Try: ${said.system?.includes('only behind the words "You could" or "Try"')}`);
    }
  });

  it('wrong clients through the turn, with and without AI help', async () => {
    for (const [name, q] of [
      ['Kathy Battle', 'How do I program battle ropes?'],
      ['Ana French', 'Is a french press good for triceps?'],
      ['May Lee', 'Is March to May a good bulk window?'],
      ['John Smith', 'Are Smith rows good for the back?'],
      ['Tom Kim', 'How is Tom Harris doing?'],
    ]) {
      const w = coachWorld(withUsers(person('id-x', name)));
      const read = await w.ask(q, { reply: 'It depends on the goal.' });
      const v = coachWorld(withUsers(person('id-x', name)));
      v.consent.revoke('id-x');
      const held = await v.ask(q, { reply: 'It depends on the goal.' });
      tell(`turn | ${name} | ${q} | block ${!!read.system?.includes('# CLIENT IN QUESTION')} | without AI help: ${held.text.replace(/\n/g, ' / ')}`);
    }
  });
});
