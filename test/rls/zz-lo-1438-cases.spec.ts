// Review cases of the LO lens for growth-project-backend#1438. Only on a lane, never merged.
import { findCoachClient, type FoundClient } from '../../src/roman/context/roman-coach-client';
import { checkCoachNumbers } from '../../src/roman/guardrails/roman-coach-numbers';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { withRomanEnabled } from '../roman/eval/harness';
import {
  BEN,
  coachWorld,
  fullRows,
  person,
  SARAH,
  SARAH_BLOCK,
  useClock,
  type Row,
} from '../roman/coach-client/coach-world';

const out: string[] = [];
const tell = (what: string, got: unknown) => out.push(`● LO ${what} => ${JSON.stringify(got)}`);
afterAll(() => process.stdout.write(`\n${out.join('\n')}\n`));

const team = (...names: string[]) => names.map((name) => ({ id: name, name }));
const shown = (f: FoundClient) =>
  f.kind === 'one' ? f.client.name : f.kind === 'unclear' ? f.question : null;
const who = (names: string[], message: string) => shown(findCoachClient(team(...names), message));
const withUsers = (...more: Row[]) => {
  const rows = fullRows();
  return { ...rows, user: [...rows.user, ...more] };
};

withRomanEnabled();
useClock();

describe('an ordinary question stays ordinary', () => {
  it.each<[string[], string]>([
    [['John Smith'], 'Is the Smith machine good for squats?'],
    [['John Smith', 'Ann Smith'], 'What can replace the Smith machine?'],
    [['John Smith'], 'smith machine or free bar for a beginner'],
    [['Ana Hill'], 'how many hill sprints a week for a runner'],
    [['Amy Chin'], 'how do I get someone to a first chin up'],
    [['Amy Chin'], 'are chin-ups better than rows'],
    [['Joon Park'], 'a workout in the park without equipment'],
    [['Dana Cross'], 'cross training for a runner'],
    [['Arnold Diaz'], 'how do I cue an Arnold press'],
    [['Autumn Lee'], 'What are good autumn workouts?'],
    [['Sarah Bell'], 'kettle bell swings, how many sets'],
    [['Rob Hall'], 'how do I rent a hall for a class'],
    [['Summer Lee', 'April Day', 'May Long'], 'What are good spring workouts?'],
    [['Summer Lee'], 'What are good summer workouts?'],
  ])('%j: %j', (names, message) => {
    const got = who(names, message);
    tell(`ordinary ${JSON.stringify(names)} ${message}`, got);
    expect(got).toBeNull();
  });

  it('the Smith machine: no client is read, and no line about a client stands under the answer', async () => {
    const w = coachWorld(withUsers(person('id-john', 'John Smith')));
    w.consent.revoke('id-john');
    const reply = 'It takes the balance work away, so it suits a first squat.';
    const held = await w.ask('Is the Smith machine good for squats?', { reply });
    const x = coachWorld(withUsers(person('id-john', 'John Smith')));
    const read = await x.ask('Is the Smith machine good for squats?', { reply });
    tell('smith held', held.text);
    tell('smith read', [read.system?.includes('John Smith, a client'), x.tables.auditLog.length]);
    expect([held.text, x.tables.auditLog.length]).toEqual([reply, 0]);
  });
});

describe('names, as a coach writes them', () => {
  it('tells what each finds', () => {
    const roster = ['Sarah Kim', 'Ben Ode', 'May Lee', 'Will Stone', 'Art Diaz', 'Grace', 'Max', 'Mark Lund'];
    for (const m of [
      ...['how is may doing', 'How is May doing?', 'May?', "May's week?", 'art?', 'How is Art?', 'Mark?', 'and Mark?'],
      ...['Grace', 'how is grace', 'How is Grace?', 'Max', "Will's numbers last week", 'How is Sarah Miller doing?'],
      ...['how was the week?', 'who has not trained?', 'Compare Sarah and Ben', 'how is Tom Kim'],
    ])
      tell(`name ${m}`, who(roster, m));
    tell('two Sarahs, sarah b?', who(['Sarah Kim', 'Sarah Bell'], 'sarah b?'));
    const asked = team('Sarah Kim', 'Sarah Bell');
    tell('asked, then Sarah B', shown(findCoachClient(asked, 'Sarah B', true)));
    expect(roster).toHaveLength(8);
  });

  it('after a question back, a third client by full name is that client', async () => {
    const w = coachWorld(withUsers(person('id-bell', 'Sarah Bell'), person('id-tom', 'Tom Kim')));
    const alone = await w.ask('How is Tom Kim doing?', { chat: 'other' });
    await w.ask('How is Sarah doing?');
    const said = await w.ask('How is Tom Kim doing?');
    tell('Tom Kim alone', alone.system?.match(/.*a client of this coach/)?.[0]);
    tell('Tom Kim after a question back', said.system?.match(/.*a client of this coach/)?.[0]);
    expect(said.system).toContain('Tom Kim, a client of this coach.');
  });
});

describe('an ordinary question after a client', () => {
  const RULE = 'Most lifters do well on 1.6 to 2.2 g of protein per kilogram a day.';
  it('a general rule reaches the coach, and nothing untrue is said of the page', async () => {
    const w = coachWorld();
    const first = await w.ask('How much protein does a lifter need?', { reply: RULE, chat: 'new' });
    await w.ask('How is Sarah doing?', { reply: 'Sarah is on track.' });
    const after = await w.ask('How much protein does a lifter need?', { reply: RULE });
    tell('rule in a new chat', first.text);
    tell('rule after Sarah', after.text);
    for (const q of ['How do I set up a deload?', 'What are good spring workouts?', 'Thanks'])
      tell(`after Sarah: ${q}`, (await w.ask(q)).row.copilot ?? null);
    tell('audit rows', w.tables.auditLog.length);
    expect([first.text, after.text]).toEqual([RULE, RULE]);
  });
  it('food for Sarah: what is left of ideas with amounts', () => {
    const given = { block: SARAH_BLOCK, coachWords: ['what should Sarah eat after training'], first: 'Sarah' };
    for (const r of [
      'Greek yogurt with oats and berries, about 30 g of protein.',
      'Sarah could have Greek yogurt with oats, about 30 g of protein.',
      'Go for eggs on toast: 25 g of protein and 400 kcal. Leave out nuts and dairy.',
    ])
      tell(`idea ${r}`, checkCoachNumbers(r, given));
    expect(given.first).toBe('Sarah');
  });
});

describe('the numbers', () => {
  it('tells what goes out', () => {
    const given = { block: SARAH_BLOCK, coachWords: ['How is Sarah doing?'], first: 'Sarah' };
    for (const r of [
      'Sarah missed 4 workouts and did 2.',
      'Sarah ate 1,640 kcal a day, so you could raise it.',
      'Weight is 154 lb.',
      'Sarah ate 140 g of protein a day.',
      'Sarah ate 2,000 kcal a day.',
      'Sarah lost 3 lb.',
      "Here is Sarah's week:\n- 1,640 kcal a day\n- 90 g of protein",
      'Sarah slept 390 minutes and walked 8,000 steps a day.',
    ])
      tell(`out ${r}`, checkCoachNumbers(r, given));
    const floor = (reply: string, loggedKcal: number, fallbackFloorKcal: number) =>
      postCheckRomanReply(reply, {
        ...{ routerClass: 'normal', context: null, exclamationAllowed: false, fallbackFloorKcal },
        coach: { loggedKcal },
      }).text;
    for (const r of [
      'Ben logged 1,400 kcal a day on average, well under the target of 2,300 kcal.',
      'Ben needs more food: 1,400 kcal a day over 5 days is low.',
      'At 1,400 kcal a day Ben is far under the target.',
      'The log shows 1,400 kcal a day, which is not enough for the training Ben does.',
      'Set Ben to 1,400 kcal.',
      'Ben can stay on 1,400 kcal for now.',
    ])
      tell(`floor 1500 ${r}`, floor(r, 1400, 1500));
    expect(BEN).toBe('id-ben');
  });
});

describe('a workout outside the plan', () => {
  it('a Quick workout of yesterday is a workout done', async () => {
    const rows = fullRows();
    const quick = {
      ...{ id: 'q1', user_id: SARAH, date: new Date('2026-12-23T00:00:00Z') },
      ...{ workout_name: 'Quick Workout', workout_type: 'strength', duration_minutes: 40 },
      created_at: new Date('2026-12-23T19:00:00Z'),
    };
    const w = coachWorld({ ...rows, clientWorkoutAssignment: [], workoutSession: [quick] });
    const said = await w.ask('How is Sarah doing?');
    const lines = said.system?.match(/^(Workouts|Last workout).*$/gm);
    tell('only a Quick workout', lines);
    expect(lines?.join(' ')).not.toContain('none done yet');
  });
});
