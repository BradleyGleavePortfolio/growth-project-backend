/** ROMAN-COUNTS-BE: how a text for the coach may use the three numbers of a workout (ClientContextWorkoutAssignment). */
export const SETS_DONE_RULE = `sets_done of sets_assigned is how much of a workout was done, exercises_skipped how
   many exercises had no set done. Say them only as numbers ("12 of 19 sets"), never why.
   When these three are null it is not known: say nothing about them.`;
