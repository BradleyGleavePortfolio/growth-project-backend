// B-AIB2-126 — hard training limits, minimum contraindication table and medical-claim filter (plan section 2). Pure data.
import {
  type ListExercise,
  findSeedById,
  findSeedByName,
  findSeedInside,
} from '../../../exercise-library/seed-catalog';

export const INJURY_AREAS = [
  'lower_back',
  'upper_back_neck',
  'shoulder',
  'elbow_wrist',
  'hip',
  'knee',
  'ankle_foot',
  'other',
] as const;
export type InjuryArea = (typeof INJURY_AREAS)[number];

export function isInjuryArea(v: unknown): v is InjuryArea {
  return typeof v === 'string' && (INJURY_AREAS as readonly string[]).includes(v);
}
export const TRAINING_BOUNDS = {
  setsMin: 1,
  setsMax: 10,
  repsMin: 1,
  repsMax: 30,
  durationMinSeconds: 5,
  durationMaxSeconds: 3_600,
  restMin: 0,
  restMax: 600,
  exercisesPerWorkoutMax: 14,
  hardSetsPerMuscleMax: 12,
  hardSetsPerMuscleWeekMax: 24,
  hardSetsPerMuscleWeekBeginnerMax: 16,
  progressLoadMaxPct: 10,
  progressRepsMax: 2,
  notesMax: 200,
  reasonMax: 200,
  summaryMax: 280,
} as const;
export const INJURY_AREA_LABEL: Record<InjuryArea, string> = {
  lower_back: 'lower back',
  upper_back_neck: 'upper back or neck',
  shoulder: 'shoulder',
  elbow_wrist: 'elbow or wrist',
  hip: 'hip',
  knee: 'knee',
  ankle_foot: 'ankle or foot',
  other: 'other',
};

// The areas an exercise loads are on its row in our list (exercise-list.data.ts): one source for both automatic builders. These
// name rules are the second net, and the only one for an exercise the list does not have. `other` never auto-drops.
const AREA_NAMES: Record<Exclude<InjuryArea, 'other'>, RegExp> = {
  knee: /squat|lunge|leg extension|jump|burpee|plyo|hang[- ]snatch/i,
  lower_back: /deadlift|good morning|back squat|sit[- ]?up|hang[- ]snatch/i,
  shoulder:
    /overhead press|shoulder press|military press|upright row|\bdips?\b|behind[- ]the[- ]neck|hang[- ]snatch/i,
  elbow_wrist: /skull ?crusher|barbell curl|wrist extension|hang[- ]snatch/i,
  hip: /back squat|front squat|deep squat|leg press/i,
  ankle_foot: /jump|\brun\b|running|sprint|burpee|hop|plyo/i,
  upper_back_neck: /shrug|overhead carry/i,
};
type LoadedArea = Exclude<InjuryArea, 'other'>;
type NamedExercise = { id: string; name: string };

/** The row of our list an exercise is: by its id, else by its name or another name for it. */
export function listRowOf(exercise: NamedExercise): ListExercise | null {
  return findSeedById(exercise.id) ?? findSeedByName(exercise.name);
}

/** The row whose injury areas an exercise has: its own, else the one its longer name holds. For the injury check only. */
export function injuryRowOf(exercise: NamedExercise): ListExercise | null {
  return listRowOf(exercise) ?? findSeedInside(exercise.name);
}

/** Injury areas (of the client's) whose name rule the exercise meets. */
export function areasByName(name: string, injuries: readonly InjuryArea[]): LoadedArea[] {
  return injuries.filter((a): a is LoadedArea => a !== 'other' && AREA_NAMES[a].test(name));
}

/** Injury areas (of the client's) that the exercise loads. */
export function contraindicatedAreas(
  exercise: NamedExercise,
  injuries: readonly InjuryArea[],
): LoadedArea[] {
  const onRow = injuryRowOf(exercise)?.injury_areas ?? [];
  const named = areasByName(exercise.name, injuries);
  return injuries.filter(
    (a): a is LoadedArea => a !== 'other' && (onRow.includes(a) || named.includes(a)),
  );
}

/**
 * Whether an automatic builder may pick the exercise by itself: never a row only a coach picks, and an advanced row only for a
 * client whose saved level is advanced. A coach may pick any row, and gets any row asked for by name.
 */
export function builderMayPick(
  exercise: NamedExercise,
  experience: string | null | undefined,
): boolean {
  const row = listRowOf(exercise);
  return !row || (!row.coach_only && (row.level !== 'advanced' || experience === 'advanced'));
}

/** The number for a set when it turns from reps to seconds and nobody gave one: 3 seconds for a rep. */
export const SECONDS_PER_REP = 3;

// SAFE 7 deny list: any sentence with one of these is removed from model-written reason / summary / notes.
export const MEDICAL_CLAIM_PATTERN =
  /\b(cures?|cured|curing|treat(s|ed|ing|ment)?|heal(s|ed|ing)?|rehab\w*|diagnos\w*|therap\w*|prescri\w*)\b|recover(y|s|ed)? from (an? |the |your )?injur/i;
export function stripMedicalClaims(text: string, max: number): string {
  const kept = text.split(/(?<=[.;!?])\s+/).filter((s) => !MEDICAL_CLAIM_PATTERN.test(s));
  return kept.join(' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
