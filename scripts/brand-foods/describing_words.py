#!/usr/bin/env python3
"""FOOD-RANK-2-BE: which words of a packaged food's name only describe it, counted from USDA's Branded Foods.

    describing_words.py <the list build.py wrote, .jsonl.gz> <usda-branded date> > src/food/food-describing-words.ts

In "UNCURED HICKORY SMOKED BACON" the last word before a comma, " - ", "with", "in" or "made" is the food; the others
describe it. A word describes when 50 or more brands write it in their names and fewer than one in ten of them ends the
name of a food with it: "uncured" 507 brands, 1 % ("bacon" 1,312 and 33 %, "elite" 20 brands). Words are read as foldedWords
(src/food/food-spelling.ts) reads them, without the words of the row's own brand and without numbers.
"""
import gzip
import json
import re
import sys
import textwrap
from collections import defaultdict

BRANDS, SHARE = 50, 0.1
LETTERS = re.compile(r"[a-z]{2,}")


def fold(word):
    if len(word) <= 3:
        return word
    if word.endswith("ies"):
        return word[:-3] + "y"
    if word.endswith("oes"):
        return word[:-2]
    return word[:-1] if word.endswith("s") and not word.endswith("ss") else word


def words(text):
    return [fold(w) for w in re.split(r"[^\w%]+", text.lower()) if w]


def count(path):
    """Per word: the brands that write it, and the brands that end the name of a food with it."""
    written, ending = defaultdict(set), defaultdict(set)
    with gzip.open(path, "rt", encoding="utf-8") as rows:
        next(rows)
        for row in map(json.loads, rows):
            brand = (row["brand"] or "").lower()
            if not brand or not row["source_key"].startswith("usda-branded:"):
                continue
            own = set(words(brand))
            parts = (re.split(r"\s(?:with|in|made)\s", p)[0] for p in re.split(r",| - ", row["name"].lower()))
            parts = [[w for w in words(p) if w not in own and not w[0].isdigit()] for p in parts]
            parts = [p for p in parts if p]
            for word in {w for p in parts for w in p}:
                written[word].add(brand)
            if parts:
                ending[parts[0][-1]].add(brand)
    return written, ending


def constant(name, note, kept):
    lines = textwrap.wrap(" ".join(sorted(kept)), 94)
    print(f"/** {note} */")
    print(f"export const {name}: ReadonlySet<string> = new Set(\n  (")
    print(" +\n".join(f"    '{line}{' ' if line is not lines[-1] else ''}'" for line in lines))
    print("  ).split(' '),\n);")


def main(path, date):
    written, ending = count(path)
    common = {w for w, brands in written.items() if len(brands) >= BRANDS and LETTERS.fullmatch(w)}
    describing = {w for w in common if len(ending[w]) < SHARE * len(written[w])}
    print("// FOOD-RANK-2-BE: words of packaged foods' names, counted and not chosen: scripts/brand-foods/describing_words.py, from")
    print(f"// USDA's Branded Foods of {date} (public domain). Do not edit by hand.")
    constant("DESCRIBING_WORDS", 'Words that only describe a food ("uncured", "creamy").', describing)
    constant("ENDING_WORDS", 'Words of 50 or more brands that name a food as well ("brew", "cupcake"), so no brand\'s own product.', common - describing)


if __name__ == "__main__":
    main(*sys.argv[1:3])
