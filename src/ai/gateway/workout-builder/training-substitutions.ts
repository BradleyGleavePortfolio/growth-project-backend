// B-AIB3-126 — contraindication substitutions (plan section 2) and the bounds pass for the per-client program generator.
// Pure data + pure functions. Which exercise loads which area is on the rows of our list (training-safety.constants.ts reads it).
import { INJURY_AREAS } from '../../../onboarding/consultation-answers';
import {
  type ListExercise,
  SEED_EXERCISES,
  findSeedById,
  findSeedByName,
  rowsAskedFor,
} from '../../../exercise-library/seed-catalog';
import { rowOf } from '../../../workout/same-exercise';
import { type PlanExerciseUnitValue, unitOf } from '../../../workout-builder/plan-exercise-fields';
import {
  SECONDS_PER_REP,
  areasByName,
  builderMayPick,
  contraindicatedAreas,
  injuryRowOf,
  listRowOf,
} from './training-safety.constants';
import { muscleOfRow } from './week-limits';

export type InjuryAreaV2 = (typeof INJURY_AREAS)[number];
type LoadedArea = Exclude<InjuryAreaV2, 'other'>;
export interface NamedExercise {
  id: string;
  name: string;
}

// Per area: first rule whose pattern matches the dropped exercise wins; its seed ids are tried in order and the first one that
// loads none of the client's areas is used. The last rule of each area is the catch-all.
export const SUBSTITUTIONS: Record<
  LoadedArea,
  ReadonlyArray<{ when: RegExp; use: readonly string[] }>
> = {
  knee: [
    { when: /jump|burpee|plyo|hop/i, use: ['seed:cardio-002', 'seed:cardio-003'] },
    { when: /leg extension/i, use: ['seed:legs-008', 'seed:legs-007'] },
    { when: /./, use: ['seed:legs-007', 'seed:legs-003', 'seed:legs-008'] },
  ],
  lower_back: [
    { when: /sit[- ]?up/i, use: ['seed:core-004', 'seed:core-001'] },
    { when: /squat/i, use: ['seed:legs-004', 'seed:legs-007'] },
    { when: /./, use: ['seed:legs-007', 'seed:legs-008'] },
  ],
  shoulder: [
    { when: /\bdips?\b/i, use: ['seed:push-007', 'seed:push-003'] },
    { when: /upright row|shrug/i, use: ['seed:pull-006', 'seed:pull-009'] },
    { when: /./, use: ['seed:push-002', 'seed:push-003'] },
  ],
  elbow_wrist: [
    { when: /curl/i, use: ['seed:pull-008'] },
    { when: /./, use: ['seed:push-007'] },
  ],
  hip: [{ when: /./, use: ['seed:legs-009', 'seed:legs-008'] }],
  ankle_foot: [{ when: /./, use: ['seed:cardio-002', 'seed:cardio-003'] }],
  upper_back_neck: [{ when: /./, use: ['seed:pull-006', 'seed:pull-009'] }],
};

/** The row of our list for a library id, or for any name of it however it is typed; null when neither matches. */
export function seedExerciseFor(
  idOrName: string,
): { id: string; name: string; bodyPart: string; target: string } | null {
  return findSeedById(idOrName) ?? findSeedByName(idOrName);
}

const AREA_KEYWORDS: ReadonlyArray<[RegExp, InjuryAreaV2]> = [
  [/knee/i, 'knee'],
  [/neck|upper back/i, 'upper_back_neck'],
  [/back|spine/i, 'lower_back'],
  [/shoulder/i, 'shoulder'],
  [/elbow|wrist/i, 'elbow_wrist'],
  [/hip/i, 'hip'],
  [/ankle|foot|feet/i, 'ankle_foot'],
];

/** Profile injuries -> area enums. Consultation writes enums; an older free-text entry maps by keyword, else `other`. */
export function toInjuryAreas(values: readonly unknown[] | null | undefined): InjuryAreaV2[] {
  const out = new Set<InjuryAreaV2>();
  for (const v of values ?? []) {
    if (typeof v !== 'string' || !v.trim()) continue;
    if ((INJURY_AREAS as readonly string[]).includes(v)) {
      out.add(v as InjuryAreaV2);
      continue;
    }
    out.add(AREA_KEYWORDS.find(([re]) => re.test(v))?.[1] ?? 'other');
  }
  return [...out];
}

/** Injury areas (of the client's) that the exercise loads: the same answer as the builder inside a workout gets. */
export const loadedAreas = contraindicatedAreas;

/** What a swap keeps: the muscle the row counts for; cardio for cardio; the same stretch for mobility. */
const kindOf = (row: ListExercise): string =>
  muscleOfRow(row) ?? (row.bodyPart === 'cardio' ? 'cardio' : `mobility ${row.target}`);

/**
 * A row of our list to put in place of `exercise`: loads none of the client's areas, may be picked at the client's level, and is
 * not in `avoid`. Null when the exercise can stay, or when nothing is left.
 */
export function substituteFor(
  exercise: NamedExercise,
  injuries: readonly InjuryAreaV2[],
  avoid: ReadonlySet<string> = new Set(),
  experience: string | null = null,
): NamedExercise | null {
  const areas = loadedAreas(exercise, injuries);
  if (areas.length === 0 && builderMayPick(exercise, experience)) return null;
  const own = injuryRowOf(exercise);
  const fits = (row: ListExercise | null): row is ListExercise =>
    row !== null &&
    row.id !== own?.id &&
    !avoid.has(row.id) &&
    loadedAreas(row, injuries).length === 0 &&
    builderMayPick(row, experience);
  const fromTable = () =>
    areas
      .flatMap(
        (area) =>
          (
            SUBSTITUTIONS[area].find((r) => r.when.test(exercise.name)) ??
            SUBSTITUTIONS[area][SUBSTITUTIONS[area].length - 1]
          ).use,
      )
      .map(findSeedById)
      .find(fits);
  // The best ranked row for the same muscle: the same equipment first, then body weight.
  const sameMuscle = () => {
    const rows = own
      ? SEED_EXERCISES.filter((row) => kindOf(row) === kindOf(own) && fits(row))
      : [];
    return (
      rows.find((r) => r.equipment === own?.equipment) ??
      rows.find((r) => r.equipment === 'body weight') ??
      rows[0]
    );
  };
  // The table is written for the exercises the name rules catch. One that only our list flags is swapped for its muscle.
  const sub =
    areasByName(exercise.name, areas).length > 0
      ? (fromTable() ?? sameMuscle())
      : (sameMuscle() ?? fromTable());
  return sub ? { id: sub.id, name: sub.name } : null;
}

const AVOID_LABEL: Record<LoadedArea, string> = {
  knee: 'loaded deep knee flexion and impact (squats, lunges, leg extension, jumps)',
  lower_back:
    'loaded spinal flexion and axial load (deadlifts, good mornings, back squat, sit-ups)',
  shoulder: 'overhead pressing, upright rows, dips and behind-the-neck work',
  elbow_wrist: 'skull crushers, heavy barbell curls and loaded wrist extension',
  hip: 'deep loaded hip flexion (deep squats, leg press)',
  ankle_foot: 'jumps, running, sprints and hops',
  upper_back_neck: 'loaded shrugs and overhead carries',
};

/** Prompt lines naming each loaded area's excluded movements and the swaps to use instead (enums and catalog names only). */
export function substitutionGuide(injuries: readonly InjuryAreaV2[]): string[] {
  return injuries
    .filter((a): a is LoadedArea => a !== 'other')
    .map((a) => {
      const swaps = [...new Set(SUBSTITUTIONS[a].flatMap((r) => r.use))]
        .map((id) => findSeedById(id)?.name)
        .filter(Boolean);
      return `${a}: avoid ${AVOID_LABEL[a]}; swap to ${swaps.join(', ')}`;
    });
}

// Plan section 2 hard bounds, as applied to the per-client multi-week generator (reps and timed work share one column there).
export const PROGRAM_BOUNDS = {
  setsMin: 1,
  setsMax: 10,
  repsOrSecondsMax: 3_600,
  restMax: 600,
  exercisesPerDayMax: 14,
  notesMax: 200,
  loadOverLastMax: 1.05,
} as const;

/** What a row without a name is called when our list does not know its id either. */
export const UNNAMED_EXERCISE = 'Exercise';

export interface ProgramRowLike {
  exercise_external_id: string;
  name: string;
  sets: number;
  reps_or_duration_seconds: number;
  weight_lbs?: number | null;
  rest_seconds?: number | null;
  notes?: string | null;
  unit?: PlanExerciseUnitValue;
}
type AreaRow = { name: string; area: string };
export interface ProgramSafetyReport {
  substituted: Array<{ from: string; to: string; area: string }>;
  removed: AreaRow[];
  kept: AreaRow[];
  /** Exercises an automatic builder may not pick for this client, and what stands there now (null: left out). */
  notPicked: Array<{ from: string; to: string | null; why: 'advanced' | 'coach_only' }>;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)));
const KEEP_WORD = /\b(keep|include|add|use|still|want|incorporate|program)\b/;
// Exclusion or alternative wording anywhere in the exercise's clause (before OR after the name) means "do not keep it".
const NEGATION =
  /\b(no|not|never|avoid|without|skip|exclude|remove|drop|replace|swap|instead|except|\w+n't|cannot|dont|doesnt|didnt|cant|wont|shouldnt|nothing|out|off|away|alternatives?|substitut\w*|rather|cut|ban(ned)?|eliminate|other than|less|fewer)\b/;
const CLAUSE_BREAK = /[.;,!?\n]|\bbut\b/;

/**
 * True only for a clear positive keep/include of `name`: a keep word and no exclusion/alternative wording anywhere in the
 * clause that names it (the text before AND after the name, up to the clause break). A mention or anything ambiguous fails
 * closed, so the injury substitution still runs.
 */
export function coachAskedToKeep(coachText: string, name: string): boolean {
  // iOS Smart Punctuation types a curly apostrophe; normalise it so "Don’t include ..." reads as a negation.
  const [text, n] = [
    coachText.toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'"),
    name.trim().toLowerCase(),
  ];
  if (n.length < 3) return false;
  for (let i = text.indexOf(n); i >= 0; i = text.indexOf(n, i + 1)) {
    const before = text.slice(0, i).split(CLAUSE_BREAK).pop() ?? '';
    const after = text.slice(i + n.length).split(CLAUSE_BREAK)[0] ?? '';
    const clause = `${before} ${after}`;
    if (KEEP_WORD.test(clause) && !NEGATION.test(clause)) return true;
  }
  return false;
}

/** Puts a row of our list in the place of a program row. A timed exercise never lands in a row of reps. */
function swapInto(row: ProgramRowLike, sub: NamedExercise, notes: string | null): void {
  row.exercise_external_id = sub.id;
  row.name = sub.name;
  row.weight_lbs = null;
  row.notes = notes;
  if (findSeedById(sub.id)?.unit === 'seconds' && unitOf(row) === 'reps') {
    row.unit = 'seconds';
    row.reps_or_duration_seconds *= SECONDS_PER_REP;
  }
}

/**
 * Server-side pass over generated program days: swap any exercise that loads a client injury area, or that an automatic builder
 * may not pick at the client's level (unless the coach asked for it: clearly for an injury, by name for the level), drop it when no safe swap exists, clamp sets / reps / rest / notes to the hard bounds, cap exercises
 * per day, and keep a load only when the client has logged that exercise (at most 105% of the last logged weight).
 */
export function applyProgramSafety(
  days: Array<{ exercises: ProgramRowLike[] }>,
  opts: {
    injuries: readonly InjuryAreaV2[];
    coachText: string;
    lastWeightById: ReadonlyMap<string, number>;
    experience?: string | null;
  },
): ProgramSafetyReport {
  const report: ProgramSafetyReport = { substituted: [], removed: [], kept: [], notPicked: [] };
  const experience = opts.experience ?? null;
  const asked = rowsAskedFor(opts.coachText);
  for (const day of days) {
    const kept: ProgramRowLike[] = [];
    const used = new Set(
      day.exercises.map(
        (r) =>
          listRowOf({ id: r.exercise_external_id, name: r.name })?.id ?? r.exercise_external_id,
      ),
    );
    for (const row of day.exercises) {
      // The checks read words: a row that came without a name has only those of its id. The coach reads row.name.
      const named = row.name && row.name !== UNNAMED_EXERCISE;
      const ex = {
        id: row.exercise_external_id,
        name: named ? row.name : row.exercise_external_id,
      };
      const areas = loadedAreas(ex, opts.injuries);
      const listed = listRowOf(ex);
      if (areas.length > 0 && coachAskedToKeep(opts.coachText, ex.name))
        report.kept.push({ name: row.name, area: areas[0] });
      else if (
        areas.length > 0 ||
        (!builderMayPick(ex, experience) && !(listed && asked.has(listed.id)))
      ) {
        const sub = substituteFor(ex, opts.injuries, used, experience); // no duplicate swaps within one day
        if (areas.length === 0)
          report.notPicked.push({
            from: row.name,
            to: sub?.name ?? null,
            why: listed?.coach_only ? 'coach_only' : 'advanced',
          });
        else if (sub) report.substituted.push({ from: row.name, to: sub.name, area: areas[0] });
        else report.removed.push({ name: row.name, area: areas[0] });
        if (!sub) continue;
        used.add(sub.id);
        swapInto(
          row,
          sub,
          areas.length > 0
            ? `Swapped from ${row.name} for the ${areas[0].replace(/_/g, ' ')} limitation.`
            : null,
        );
      }
      row.sets = clamp(row.sets, PROGRAM_BOUNDS.setsMin, PROGRAM_BOUNDS.setsMax);
      row.reps_or_duration_seconds = clamp(
        row.reps_or_duration_seconds,
        1,
        PROGRAM_BOUNDS.repsOrSecondsMax,
      );
      if (row.rest_seconds != null)
        row.rest_seconds = clamp(row.rest_seconds, 0, PROGRAM_BOUNDS.restMax);
      if (row.notes) row.notes = row.notes.slice(0, PROGRAM_BOUNDS.notesMax);
      if (row.weight_lbs != null) {
        const own = rowOf(row.exercise_external_id, row.name);
        const last = own ? opts.lastWeightById.get(own.id) : undefined;
        row.weight_lbs =
          last && last > 0
            ? Math.min(row.weight_lbs, Math.round(last * PROGRAM_BOUNDS.loadOverLastMax))
            : null;
      }
      kept.push(row);
    }
    day.exercises = kept.slice(0, PROGRAM_BOUNDS.exercisesPerDayMax);
  }
  return report;
}
