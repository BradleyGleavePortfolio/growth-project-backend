// PROGRAM-WORDS: a beginner reads the ready programs without a trainer's words, and the plan itself does not move.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';

const fx = parseFixture(
  readFileSync(join(__dirname, '..', 'seed', 'clinic-programs.v1.json'), 'utf8'),
);
const m = fx.materialisation;
const plans = fx.programs.flatMap((p) => [
  ...p.plans,
  ...p.frequency_variants.flatMap((v) => v.additional_plans),
]);
const swaps = Object.values(m.equipment_overrides).flatMap((byVariant) =>
  Object.values(byVariant).flatMap((v) => v.by_week.flatMap((week) => Object.values(week))),
);
const notes = [...plans.flatMap((p) => p.exercises), ...swaps].flatMap((e) =>
  e.notes ? [e.notes] : [],
);
const care = m.overlays['extra-care'].notes_suffix;
/** How every note begins. The server reads the unit, WORK and the effort from it; the app turns it into "Warm-up, effort 2 of 10." */
const START =
  /^(?:REPS|SECONDS)\. (?:RPE \d(?:-\d)?\. (?:WORK|WARM-UP|COOLDOWN|PRACTICE|MOBILITY|CONDITIONING)|WORK\. RPE \d(?:-\d)?)\. (?=[A-Z])/;
/** Words a trainer says to a trainer. */
const JARGON =
  /\bRPE\b|regression|unloaded|front-loaded|depth|target|rehears|hinge|lever|limb|lockout|grinding|technique|cadence|end range|\brange\b|transfer|brace|anchor|neutral|per side|overlay|progression|Session [AB]\b|measured start|supported (?:session|start)|over load|unconfirmed|movement pattern|specialist/i;

describe('the words of the ready programs', () => {
  it('every note keeps its start, and after it stands no word of the trade', () => {
    expect(notes).toHaveLength(404);
    expect(notes.filter((n) => !START.test(n))).toEqual([]);
    expect(
      [...new Set(notes.map((n) => n.replace(START, '')))].filter((n) => JARGON.test(n)),
    ).toEqual([]);
  });

  it('the extra-care words, the reasons and the descriptions are plain too', () => {
    const read = [
      care,
      ...Object.values(m.why_templates).flat(),
      ...fx.programs.map((p) => p.data.description ?? ''),
    ];
    expect(read.filter((line) => JARGON.test(line))).toEqual([]);
  });

  it('a careful start still says effort 2 to 3, one set, skip and ask, and fits the note', () => {
    const foundations = fx.programs.find((p) => p.fixture_key === 'steady-foundations')!;
    const work = materialiseClientPlans(
      foundations.plans,
      'steady-foundations',
      { selected_days: 2, equipment_variant: 'supported-unloaded', overlay: 'extra-care' },
      m,
    ).flatMap((p) => p.exercises.filter((e) => /\bWORK\./.test(e.notes ?? '')));
    expect(work.length).toBeGreaterThan(0);
    for (const { notes: note } of work) {
      expect(note).toMatch(
        /^(?:REPS|SECONDS)\. RPE 2-3\. WORK\. .*\bone set only\b.*\bSkip any movement\b.*\bAsk your coach\b/,
      );
      expect(note!.length).toBeLessThanOrEqual(500);
    }
  });

  it('exercises, sets, counts, weights, rests, days and the effort of each row are those of before', () => {
    const start = (n?: string | null) =>
      n ? [/^\w+/.exec(n)![0], /RPE [\d-]+/.exec(n)![0], /\bWORK\./.test(n)] : n;
    const rows = JSON.stringify([
      plans.map((p) => [p.data, p.exercises.map((e) => ({ ...e, notes: start(e.notes) }))]),
      swaps.map((e) => ({ ...e, notes: start(e.notes) })),
    ]);
    expect(createHash('sha256').update(rows).digest('hex')).toBe(
      '32c8a8b2d264bbf73006765a7d0b1895d918e6e65ade356afc1bf11aa1099567',
    );
  });

  it('LO: at home the light practice sets are for the first two exercises after the warm-up, not for the Wall Slide', () => {
    const strength = fx.programs.find((p) => p.fixture_key === 'considered-strength')!;
    const day = materialiseClientPlans(
      strength.plans,
      'considered-strength',
      { selected_days: 3, equipment_variant: 'home-dumbbells', overlay: null },
      m,
    )[0].exercises;
    expect(day.slice(0, 2).map((e) => e.exercise_external_id)).toEqual(['cat-cow', 'wall-slide']);
    expect(day[1].notes).toContain('WARM-UP');
    expect(day[0].notes).toContain('each of the first two exercises after the warm-up');
  });

  it('Dead Bug says that an arm and the opposite leg both move', () => {
    const rows = plans
      .flatMap((p) => p.exercises)
      .filter((e) => e.exercise_external_id === 'dead-bug');
    expect(rows).toHaveLength(12);
    for (const { notes: note } of rows) expect(note).toContain('with an arm and the opposite leg');
  });
});
