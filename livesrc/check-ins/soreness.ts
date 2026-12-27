/**
 * SORENESS-UNASKED-BE: the one rule for CheckIn.soreness. The column is required and means 1 to 5, but the
 * app never asks a client about soreness, so every row it writes holds 0. A whole number from 1 to 5 is an
 * answer; everything else was not asked and is null. Every reader of the column goes through this file
 * (guarded by test/soreness-unasked.spec.ts); only the exports copy the stored number.
 */
export function askedSoreness(stored: number | null | undefined): number | null {
  return typeof stored === 'number' && Number.isInteger(stored) && stored >= 1 && stored <= 5
    ? stored
    : null;
}

/**
 * For a text a model reads: the field only when it was asked. Never null there, because Roman's facts say
 * "null means unknown, say so", and the app has no field a client could fill in.
 */
export function sorenessForModel(stored: number | null | undefined): { soreness?: number } {
  const soreness = askedSoreness(stored);
  return soreness === null ? {} : { soreness };
}

/** For an answer to the app: the whole check-in, with null in place of a soreness nobody was asked about. */
export function checkInForApp<T extends { soreness: number }>(
  row: T,
): Omit<T, 'soreness'> & { soreness: number | null } {
  return { ...row, soreness: askedSoreness(row.soreness) };
}
