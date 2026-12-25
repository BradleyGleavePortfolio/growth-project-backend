jest.mock('../src/copilot/copilot-turn', () => jest.requireActual('../src/copilot/copilot-turn.brkfix'));
// b#1408, LS lens, round 1, C1. A workout saved as a plain date and asked for the same day next week gets its suggestion:
// that day lies inside the move window (now + 7 days) when it is saved as a plain date, and main gives the card.
import 'reflect-metadata';
import { copilotChange, type CopilotFacts } from '../src/copilot/copilot-turn';

const plain = new Date('2026-10-13T00:00:00.000Z'); // Tuesday 13 October, as a coach saves a single workout
const factsIn = (tz: string): CopilotFacts => ({
  sources: [],
  sessions: [{ assignment_id: '33333333-3333-4333-8333-333333333333', workout: 'Legs', at: plain }],
  target: null,
  floor: 1500,
  tz,
});
const asked = { kind: 'move_session', session: 'S1', to: '2026-10-20', reason: 'Away this week.' };
const dayIn = (at: string, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, dateStyle: 'short' }).format(new Date(at));

describe('C1: a plain date moved to the same day next week, asked on its own morning', () => {
  it.each([
    ['Europe/London', '2026-10-13T08:00:00Z'], // 09:00
    ['Asia/Kolkata', '2026-10-13T03:30:00Z'], // 09:00
    ['Asia/Tokyo', '2026-10-13T01:00:00Z'], // 10:00
    ['Australia/Sydney', '2026-10-13T01:00:00Z'], // 12:00
  ])('%s: the suggestion is there and names Tuesday 20 October', (tz, now) => {
    const change = copilotChange(asked, factsIn(tz), new Date(now))?.change;
    const to = change?.kind === 'move_session' ? change.to_at : null;
    expect(to && dayIn(to, tz)).toBe('2026-10-20');
  });

  it('New York, 09:00: the suggestion is there and names Tuesday 20 October (green already)', () => {
    const change = copilotChange(asked, factsIn('America/New_York'), new Date('2026-10-13T13:00:00Z'))?.change;
    const to = change?.kind === 'move_session' ? change.to_at : null;
    expect(to && dayIn(to, 'America/New_York')).toBe('2026-10-20');
  });
});
