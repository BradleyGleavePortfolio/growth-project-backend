// LO lens, throwaway: a plain date asked for the same weekday next week.
import { copilotChange } from '../src/copilot/copilot-turn';
const facts = (tz: string): any => ({ sources: [], target: null, floor: 1500, tz, sessions: [{ assignment_id: '33333333-3333-4333-8333-333333333333', workout: 'Legs', at: new Date('2026-10-13') }] });
const ask = (tz: string, now: string, to: string) => {
  const c = copilotChange({ kind: 'move_session', session: 'S1', to, reason: 'Busy that day.' }, facts(tz), new Date(now))?.change;
  return c?.kind === 'move_session' ? new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(c.to_at)) : null;
};
it.each([
  ['Europe/London', '2026-10-13T08:00:00Z'], // Tuesday 09:00
  ['Asia/Kolkata', '2026-10-13T03:30:00Z'], // 09:00
  ['Asia/Tokyo', '2026-10-13T01:00:00Z'], // 10:00
])('%s, Tuesday morning: "next Tuesday instead" gives a suggestion for Tuesday 20', (tz, now) => {
  expect(ask(tz, now, '2026-10-20')).toBe('2026-10-20');
});
it.each(['America/New_York', 'America/Los_Angeles', 'Europe/London', 'Asia/Tokyo', 'Pacific/Auckland'])('%s: Thursday is Thursday', (tz) => {
  expect(ask(tz, '2026-10-13T16:00:00Z', '2026-10-15')).toBe('2026-10-15');
});
