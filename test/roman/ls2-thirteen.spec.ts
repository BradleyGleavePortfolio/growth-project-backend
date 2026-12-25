// @ts-nocheck
// LS seat, round 2, never merged: a day of thirteen beside a longer day. The line stands for the longer one already, so
// naming the five more costs what leaving them out would save. Red says: an older part goes that main keeps.
import { renderClientContext as here } from '../../src/roman/context/roman-client-context.renderer';
import { renderClientContext as main } from '../../src/roman/context/lsmain.renderer';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

const rows = (n) => Array.from({ length: n }, (_, i) => ({ name: `Barbell Row ${100 + i}`, sets: 3, reps: 10, cue: i < 8 ? 'Slow on the way down' : null }));
it.each([[13, 24], [24, 13], [13, 13], [12, 24], [8, 24], [24, 24]])('%i today, %i on the next day: main and here leave out the same older parts at every fill', async (a, b) => {
  const svc = new RomanClientContextService(makePersonaDb().prisma, new FakeSafetyIntakeSource(), grantAllEgress());
  const h = structuredClone((await svc.build({ id: P1, role: 'student' }, NOW)).context);
  const day = (name, n) => ({ date: '2026-10-01', name, type: 'strength', exercise_count: n, exercises: rows(Math.min(n, 24)) });
  h.plan.today_session = day('Push', a); h.plan.next_session = day('Pull', b);
  h.wearables.days = Array.from({ length: 7 }, (_, i) => ({ date: `2026-09-2${i}`, steps: 8000, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: 70, readiness_score: 72 }));
  const m = structuredClone(h);
  for (const s of [m.plan.today_session, m.plan.next_session]) { delete s.exercise_count; s.exercises = s.exercises.slice(0, 8).map((e) => ({ name: e.name, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', cue: e.cue })); }
  const off = [];
  h.coach.guidelines = m.coach.guidelines = 'g'; const at = main(m).rendered.length;
  for (let to = 13800; to <= 14100; to += 4) {
    h.coach.guidelines = m.coach.guidelines = 'g'.repeat(to - at + 1);
    const x = main(m).context.data_quality.truncated, y = here(h).context.data_quality.truncated;
    const e = y.filter((q) => !x.includes(q) && !/short$/.test(q)); if (e.length) off.push(`${Math.ceil(to / 4)}: ${e}`);
  }
  expect(off).toEqual([]);
});
