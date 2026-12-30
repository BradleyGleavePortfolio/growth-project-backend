/**
 * FOOD-SECOND-TRY-BE: the brand words the spelling fix would take for a misspelled food, counted from USDA's Branded Foods.
 *
 *     npx ts-node -T scripts/brand-foods/brand-words.ts <the list build.py wrote, .jsonl.gz> <usda-branded date> \
 *       > src/food/food-brand-words.ts
 *
 * "pantry" (Market Pantry) is one letter from "pastry" and "gardein" one from "garden". While Open Food Facts answers, the
 * brands of its rows keep such a word; while it refuses, these words stand in for them. A word is listed when the brands
 * of 5 or more of USDA's packaged foods hold it and correctFoodQuery (src/food/food-spelling.ts), with the catalog the
 * server ships, would change it. A swap of two letters ("protien") is corrected whoever writes it, so it is not listed.
 */
import { createReadStream, readFileSync } from 'fs';
import { join } from 'path';
import { createInterface } from 'readline';
import { createGunzip } from 'zlib';
import { buildFoodVocabulary, correctFoodQuery } from '../../src/food/food-spelling';
import { parseUsdaFoods, usdaFoodRow } from '../load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../seed-built-in-foods';

const FOODS = 5;
const DATA = join(__dirname, '../../prisma/data');

async function main(list: string, date: string): Promise<void> {
  const vocabulary = buildFoodVocabulary([
    ...parseSeedFoods(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')).map((f) =>
      seedFoodRow(f),
    ),
    ...parseUsdaFoods(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).map((f) => usdaFoodRow(f)),
  ]);
  const foods = new Map<string, number>();
  const lines = createInterface({ input: createReadStream(list).pipe(createGunzip()) });
  for await (const line of lines) {
    const row = JSON.parse(line) as { source_key?: string; brand?: string | null };
    if (!row.brand || !row.source_key?.startsWith('usda-branded:')) continue;
    for (const word of new Set(row.brand.toLowerCase().match(/\p{L}+/gu) ?? []))
      foods.set(word, (foods.get(word) ?? 0) + 1);
  }
  const kept = [...foods]
    .filter(([word, count]) => {
      const heldBy = [{ name: '', brand_or_restaurant: word }];
      return (
        count >= FOODS &&
        /^[a-z]+$/.test(word) &&
        correctFoodQuery(word, vocabulary) !== null &&
        correctFoodQuery(word, vocabulary, [], { heldBy }) === null
      );
    })
    .map(([word]) => word)
    .sort();
  const text: string[] = [];
  for (const word of kept) {
    const last = text[text.length - 1];
    if (last === undefined || last.length + word.length + 1 > 92) text.push(word);
    else text[text.length - 1] = `${last} ${word}`;
  }
  process.stdout
    .write(`// FOOD-SECOND-TRY-BE: counted and not chosen by scripts/brand-foods/brand-words.ts, from USDA's Branded Foods of ${date}
// (public domain). Do not edit by hand.
/** Words of brands that are one letter from a food's ("pantry", "gardein"), so the spelling fix would change them. */
export const BRAND_WORDS: ReadonlySet<string> = new Set(
  (
${text.map((line, i) => `    '${line}${i < text.length - 1 ? ' ' : ''}'`).join(' +\n')}
  ).split(' '),
);
`);
}

void main(process.argv[2], process.argv[3]);
