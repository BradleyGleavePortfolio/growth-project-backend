import { readFileSync } from 'fs';
import { join } from 'path';
import type { WordsFile } from '../../scripts/swap-program-words';

const seed = (name: string) => readFileSync(join(__dirname, '../../seed', name), 'utf8');
export const FIXTURE = seed('clinic-programs.v1.json');
export const WORDS = seed('clinic-programs.words.json');
export const words: WordsFile = JSON.parse(WORDS);

/** The v1 file, made again from ours and the words: every text back to the old one, then the version. */
export const OLD_FIXTURE = words.texts
  .reduce((raw, [old, text]) => raw.replaceAll(JSON.stringify(text), JSON.stringify(old)), FIXTURE)
  .replace(
    `"fixture_version": "${words.to_version}"`,
    `"fixture_version": "${words.from.fixture_version}"`,
  );
