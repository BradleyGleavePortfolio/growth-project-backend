/**
 * scripts/exercise-clip-names.ts (CLIPS-ON-BE): the name each exercise clip needs. See docs/exercise-clips.md.
 *
 *   npx ts-node scripts/exercise-clip-names.ts            the id and the name of every exercise
 *   npx ts-node scripts/exercise-clip-names.ts <folder>   what this folder is missing, and what fits no exercise
 *
 * It reads our list and the folder, nothing else, and changes nothing.
 */
import { readdirSync } from 'node:fs';
import { EXERCISE_LIST } from '../src/exercise-library/exercise-list.data';

export function clipNames(folder: string | undefined, print: (line: string) => void): void {
  if (!folder) {
    for (const row of EXERCISE_LIST) print(`${row.id}  ${row.name}`);
    return;
  }
  // A computer's own hidden files (.DS_Store) are no clips.
  const files = readdirSync(folder).filter((file) => !file.startsWith('.'));
  const missing = EXERCISE_LIST.filter((row) => !files.includes(`${row.id}.mp4`));
  const clips = new Set(EXERCISE_LIST.map((row) => `${row.id}.mp4`));
  const strange = files.filter((file) => !clips.has(file)).sort();
  print(`Exercises without a clip here: ${missing.length} of ${EXERCISE_LIST.length}`);
  for (const row of missing) print(`  ${row.id}.mp4  ${row.name}`);
  print(`Files that fit no exercise: ${strange.length}`);
  for (const file of strange) print(`  ${file}`);
}

if (require.main === module) {
  try {
    clipNames(process.argv[2], (line) => process.stdout.write(`${line}\n`));
  } catch {
    process.stderr.write(`This folder cannot be read: ${process.argv[2]}\n`);
    process.exitCode = 1;
  }
}
