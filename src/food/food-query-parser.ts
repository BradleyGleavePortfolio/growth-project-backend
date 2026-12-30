// Natural-language quantity/unit extractor for food search queries.
//
// Users type things like "6oz chicken breast", "1/2 cup oats", "2 slices
// bread". Previously the entire string went through trigram similarity,
// which both produced bad matches and forced the user to re-enter the
// quantity in the picker. This module pulls the leading number + unit out
// of the query and hands the remaining noun phrase to the upstream search,
// leaving the quantity/unit for mobile to pre-fill.
//
// The regex is intentionally narrow — it only matches a number (decimal or
// fraction) followed by a known unit followed by at least one more token.
// Anything else falls through to "no parse, use the whole query as the food
// name", which is the safe default (one exception: a count of pieces, PIECES_RE). We do NOT try to extract brands, adjectives,
// or compound quantities ("1 cup of oats AND a banana") — those are out of
// scope for the Trainerize-grade floor (see audit §9 / §10).

export type CanonicalUnit = 'g' | 'oz' | 'cup' | 'tbsp' | 'tsp' | 'slice' | 'piece';

export interface ParsedFoodQuery {
  /** Numeric quantity if one was parsed (e.g. 0.5 for "1/2"). */
  quantity?: number;
  /** Canonical unit (plural/synonyms folded). */
  unit?: CanonicalUnit;
  /** Remaining food noun phrase, trimmed, to send to upstream search. */
  foodName: string;
}

// Plural / synonym → canonical unit. Lowercased; longest forms first to
// avoid partial matches (e.g. "tablespoons" before "tablespoon").
const UNIT_MAP: Record<string, CanonicalUnit> = {
  grams: 'g',
  gram: 'g',
  g: 'g',
  oz: 'oz',
  ounces: 'oz',
  ounce: 'oz',
  cups: 'cup',
  cup: 'cup',
  tablespoons: 'tbsp',
  tablespoon: 'tbsp',
  tbsp: 'tbsp',
  tbs: 'tbsp',
  teaspoons: 'tsp',
  teaspoon: 'tsp',
  tsp: 'tsp',
  slices: 'slice',
  slice: 'slice',
  pieces: 'piece',
  piece: 'piece',
};

// Sorted longest-first to anchor regex greedily on multi-letter units.
const UNIT_ALTERNATION = Object.keys(UNIT_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');

// Allow: decimal ("0.5", "1.25"), fraction ("1/2", "3/4"), or integer ("12").
// Captures: 1=quantity, 2=unit, 3=remaining food name.
// `\s*` between quantity and unit so "6oz" and "6 oz" both match.
const QUERY_RE = new RegExp(
  `^\\s*(\\d+\\/\\d+|\\d+(?:\\.\\d+)?)\\s*(${UNIT_ALTERNATION})\\b\\s+(.+?)\\s*$`,
  'i',
);

// FOOD-PORTION-WORDS-BE: "chicken nuggets 6 piece", "tyson 5 piece nuggets": a count of pieces behind the first word.
// 1=the words before, 2=quantity, 3=the words after.
const PIECES_RE = /^(.*\S)\s+(\d+)[\s-]*(?:pieces?|pcs?)\b(.*)$/i;

/** FOOD-PORTION-WORDS-BE: the text without a typed size ("medium banana": "banana"); null when it holds none, or no more. */
export function withoutSize(text: string): string | null {
  const words = text.split(/\s+/).filter(Boolean);
  const rest = words.filter((w) => !/^(?:small|medium|large)$/i.test(w));
  return rest.length && rest.length < words.length ? rest.join(' ') : null;
}

function parseNumeric(raw: string): number | null {
  if (raw.includes('/')) {
    const [num, denom] = raw.split('/').map((s) => parseFloat(s));
    if (!Number.isFinite(num) || !Number.isFinite(denom) || denom === 0) return null;
    return num / denom;
  }
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pull a leading "<qty> <unit>" off the query, if present, and return the
 * remaining food name. On no match returns `{ foodName: original.trim() }`
 * with no quantity/unit. Always safe — never throws. `readsPieces` false: a count behind the first word stays in the name.
 */
export function parseFoodQuery(q: string, readsPieces = true): ParsedFoodQuery {
  const trimmed = (q || '').trim();
  if (!trimmed) return { foodName: '' };

  const match = QUERY_RE.exec(trimmed);
  const pieces = match || !readsPieces ? null : PIECES_RE.exec(trimmed);
  if (pieces)
    return {
      quantity: Number(pieces[2]),
      unit: 'piece',
      foodName: `${pieces[1]} ${pieces[3].trim()}`.trim(),
    };
  if (!match) return { foodName: trimmed };

  const [, qtyRaw, unitRaw, foodName] = match;
  const quantity = parseNumeric(qtyRaw);
  const unit = UNIT_MAP[unitRaw.toLowerCase()];
  if (quantity == null || !unit || !foodName.trim()) {
    return { foodName: trimmed };
  }

  return {
    quantity,
    unit,
    foodName: foodName.trim(),
  };
}
