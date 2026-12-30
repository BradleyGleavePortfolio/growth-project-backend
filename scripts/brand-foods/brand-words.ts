/**
 * FOOD-SECOND-TRY-BE: the words of packaged foods the spelling fix would take for a misspelled food, counted from USDA's
 * Branded Foods.
 *
 *     npx ts-node -T scripts/brand-foods/brand-words.ts <the list build.py wrote, .jsonl.gz> <usda-branded date> \
 *       > src/food/food-brand-words.ts
 *
 * "string" (cheese) is one letter from "spring", "pantry" (Market Pantry) one from "pastry", "gardein" one from "garden".
 * Listed are the words correctWord (src/food/food-spelling.ts), with the catalog the server ships, would change:
 * PACK_WORDS, which 20 or more brands write in their foods' names ("chesse" 15 brands, "bluberry" 11), and BRAND_WORDS,
 * which the brands of 5 or more foods hold. A word of 4 or 5 letters is one letter from many, so there 5 brands are enough
 * ("latte", no "late", 351; "wafle" 2, "chese" 1). A swap of two letters ("protien") is corrected whoever writes it.
 */
import { createReadStream, readFileSync } from 'fs';
import { join } from 'path';
import { createInterface } from 'readline';
import { createGunzip } from 'zlib';
import { buildFoodVocabulary, correctFoodQuery, correctWord } from '../../src/food/food-spelling';
import { parseUsdaFoods, usdaFoodRow } from '../load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../seed-built-in-foods';

/** The brands that make a word of their foods' names a real one, by its length. */
const brandsFor = (word: string) => (word.length > 5 ? 20 : 5);
/** The foods whose brand makes a word a brand's. */
const BRAND_FOODS = 5;
const DATA = join(__dirname, '../../prisma/data');
const wordsOf = (text: string) => new Set(text.toLowerCase().match(/\p{L}+/gu) ?? []);

function constant(name: string, note: string, words: string[]): string {
  const lines: string[] = [];
  for (const word of words.sort()) {
    const last = lines[lines.length - 1];
    if (last === undefined || last.length + word.length + 1 > 92) lines.push(word);
    else lines[lines.length - 1] = `${last} ${word}`;
  }
  const text = lines.map((line, i) => `    '${line}${i < lines.length - 1 ? ' ' : ''}'`);
  return `/** ${note} */\nexport const ${name}: ReadonlySet<string> = new Set(\n  (\n${text.join(' +\n')}\n  ).split(' '),\n);\n`;
}

async function main(list: string, date: string): Promise<void> {
  const vocabulary = buildFoodVocabulary([
    ...parseSeedFoods(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')).map((f) =>
      seedFoodRow(f),
    ),
    ...parseUsdaFoods(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).map((f) => usdaFoodRow(f)),
  ]);
  const writtenBy = new Map<string, Set<string>>();
  const brandFoods = new Map<string, number>();
  const lines = createInterface({ input: createReadStream(list).pipe(createGunzip()) });
  for await (const line of lines) {
    const row = JSON.parse(line) as { source_key?: string; name: string; brand?: string | null };
    if (!row.brand || !row.source_key?.startsWith('usda-branded:')) continue;
    for (const word of wordsOf(row.name))
      writtenBy.set(word, (writtenBy.get(word) ?? new Set()).add(row.brand.toLowerCase()));
    for (const word of wordsOf(row.brand)) brandFoods.set(word, (brandFoods.get(word) ?? 0) + 1);
  }
  const changed = (word: string) =>
    /^[a-z]+$/.test(word) &&
    correctWord(word, vocabulary) !== null &&
    correctFoodQuery(word, vocabulary, [], {
      heldBy: [{ name: word, brand_or_restaurant: null }],
    }) === null;
  const pack = [...writtenBy]
    .filter(([word, brands]) => brands.size >= brandsFor(word))
    .map(([word]) => word)
    .filter(changed);
  const brand = [...brandFoods]
    .filter(([, foods]) => foods >= BRAND_FOODS)
    .map(([word]) => word)
    .filter(changed);
  process.stdout.write(
    "// FOOD-SECOND-TRY-BE: counted and not chosen by scripts/brand-foods/brand-words.ts, from USDA's Branded Foods of " +
      `${date}\n// (public domain): words the spelling fix would change. Do not edit by hand.\n` +
      constant(
        'PACK_WORDS',
        'Words many brands write in the names of their foods ("string" cheese, no "spring"; "latte", no "late").',
        pack,
      ) +
      constant(
        'BRAND_WORDS',
        'Words the brands of 5 or more foods hold ("gardein", no "garden").',
        brand,
      ),
  );
}

void main(process.argv[2], process.argv[3]);
