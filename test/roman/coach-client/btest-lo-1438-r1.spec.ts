// B-tests of the LO lens, round 1, growth-project-backend#1438. Each is red at bba6cfb49ca235b6761210f2e03e8ce9dd028e72.

import { withRomanEnabled } from '../eval/harness';
import { coachWorld, fullRows, late, person, SARAH, useClock, type Row } from './coach-world';

type Client = { id: string; name: string };
type Found = { kind: string; client: Client; question: string };
type Finder = { findCoachClient(clients: Client[], message: string): Found };

const found = (names: string[], message: string): string | null => {
  const clients = names.map((name) => ({ id: name, name }));
  const hit = late<Finder>('context/roman-coach-client').findCoachClient(clients, message);
  return hit.kind === 'one' ? hit.client.name : hit.kind === 'unclear' ? hit.question : null;
};
const withUsers = (...more: Row[]) => {
  const rows = fullRows();
  return { ...rows, user: [...rows.user, ...more] };
};

withRomanEnabled();
useClock();

describe('B1: a word of the gym or the season is no client', () => {
  it.each<[string[], string]>([
    [['John Smith'], 'Is the Smith machine good for squats?'],
    [['John Smith', 'Ann Smith'], 'What can replace the Smith machine?'],
    [['Arnold Diaz'], 'how do I cue an Arnold press'],
    [['Amy Chin'], 'how do I get someone to a first chin up'],
    [['Ana Hill'], 'how many hill sprints a week for a runner'],
    [['Dana Cross'], 'cross training for a runner'],
    [['Joon Park'], 'a workout in the park without equipment'],
    [['Autumn Lee'], 'What are good autumn workouts?'],
    [['Monday Okoro'], 'what should I do on monday'],
  ])('%j: %j names nobody', (names, message) => expect(found(names, message)).toBeNull());

  it.each<[string[], string, string]>([
    [['John Smith'], 'How is Smith doing?', 'John Smith'],
    [['Ana Hill'], 'How is Hill doing?', 'Ana Hill'],
    [['Autumn Lee'], 'How is Autumn doing?', 'Autumn Lee'],
  ])('pin, green before and after: %j: %j', (names, message, name) =>
    expect(found(names, message)).toBe(name),
  );

  it('the answer on the machine has no line on a client under it, and no client is read', async () => {
    const reply = 'It takes the balance work away, so it suits a first squat.';
    const w = coachWorld(withUsers(person('id-john', 'John Smith')));
    w.consent.revoke('id-john');
    expect((await w.ask('Is the Smith machine good for squats?', { reply })).text).toBe(reply);
    expect(w.tables.auditLog).toHaveLength(0);
  });
});

it('B2: after a question back, a third client by full name is that client, not one of the two', async () => {
  const w = coachWorld(withUsers(person('id-bell', 'Sarah Bell'), person('id-tom', 'Tom Kim')));
  await w.ask('How is Sarah doing?');
  const said = await w.ask('How is Tom Kim doing?');
  expect(said.system).toContain('Tom Kim, a client of this coach.');
  expect(said.system).not.toContain('Sarah Kim, a client of this coach.');
});

describe('B3: after an answer about a client', () => {
  const PAGE_HAS_THEM = "Sarah's page in Clients has them";

  it('a general rule still reaches the coach', async () => {
    const reply = 'Most lifters do well on 1.6 to 2.2 g of protein per kilogram a day.';
    const w = coachWorld();
    await w.ask('How is Sarah doing?', { reply: 'Sarah is on track.' });
    expect((await w.ask('How much protein does a lifter need?', { reply })).text).toBe(reply);
  });

  it("the page is not said to hold numbers that are not the client's", async () => {
    const reply = 'Greek yogurt with oats and berries, about 30 g of protein.';
    const said = await coachWorld().ask('what should Sarah eat after training', { reply });
    expect(said.text).not.toContain(PAGE_HAS_THEM);
  });
});

it('B4: a Quick workout of yesterday is a workout done', async () => {
  const quick = {
    ...{ id: 'quick-1', user_id: SARAH, date: new Date('2026-12-23T00:00:00Z') },
    ...{ workout_name: 'Quick Workout', workout_type: 'strength', duration_minutes: 40 },
    created_at: new Date('2026-12-23T19:00:00Z'),
    exercises: [],
  };
  const rows = { ...fullRows(), clientWorkoutAssignment: [], workoutSession: [quick] };
  const said = await coachWorld(rows).ask('How is Sarah doing?');
  expect(said.system).toContain('Last workout: Quick workout, December 23. Next: none planned.');
});
