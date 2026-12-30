#!/usr/bin/env python3
"""BRAND-LIST-BUILDER-BE (agent 203): build the brand list file from USDA Branded Foods and Open Food Facts US.

One command turns two free downloads into one checked list of packaged foods, every number per 100 g (per 100 ml
for a product USDA measures in ml). It loads nothing: a later load step reads the file. Python 3 standard library
only. The output is the same bytes every run for the same two inputs.

Downloads (read 2026-12-10):
  USDA FoodData Central, Branded Foods, JSON zip of 2026-10-29 (195,941,393 bytes). Licence: public domain (CC0 1.0).
    curl -LO https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip
    The JSON zip, not the CSV zip: only the JSON holds the label's own calories per serving (labelNutrients), which
    the 10% check below needs.
  Open Food Facts, the full CSV export (tab-separated, 211 columns; 1,561,805,911 bytes, gzip made 2026-12-08).
    Licence: Open Database License 1.0 (ODbL), its contents under the Database Contents License 1.0.
    curl -LO https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz

Run:
  python3 scripts/brand-foods/build.py FoodData_Central_branded_food_json_2026-10-29.zip \
    en.openfoodfacts.org.products.csv.gz brand-foods.jsonl.gz
  A folder holding one cut file runs too (test/fixtures/brand-foods/usda-branded and off-us, cut by cut-fixture.py).
  The run prints a report: the size (the foods found, those of a whole list, those left out for no barcode, the rows of
  the list, bytes, peak memory, run time, the Postgres estimate), the foods with a name in each place and those with a
  label serving, then four lists of names for a person to read before the load (steps 3 to 6), then what comes next. A
  name is taken out only when it is in NO_BRAND, holds no letter or digit, or is not text; the last list,
  "read_as_no_brand", shows each one. A source that gives no food stops the build.

THE LOAD, step by step. It is done once, on the owner's own word. A button on GitHub does steps 1, 2, 7 and 8 and the counts
of steps 3, 4 and 6 (docs/food-list.md); a person still reads the names. By hand:
  First: the live server must hold growth-project-backend#1343. Ask the operator. Before that a load changes nothing in
     the app, so stop here.
  Work in this repo's folder and do the steps in order. An answer that is not the good one: stop and tell the operator.
  Steps 1 to 7 change nothing in the app.
  1. Download the two files with the two curl lines above. Then look at their sizes:
       ls -l FoodData_Central_branded_food_json_2026-10-29.zip en.openfoodfacts.org.products.csv.gz
     Good: 195941393 for the first; 1561805911 for the second on 2026-12-08, and a little more each day.
  2. Build the list: copy the two lines under "Run" above. It takes some minutes and prints nothing until it is done.
     Good: a report that ends with "Next: step 3". Stop: an error, or STOP in capital letters. After an error a
     brand-foods.jsonl.gz in this folder is an older list: never load it.
  3. Read "rows_found". Good: exactly 414,509 usda-branded (USDA, one fixed file), and near 488,556 off (Open Food
     Facts, a new file each day), as in the build of growth-project-backend#1291. More than ten percent away, the
     report ends with STOP.
     "rows" is what the list holds. An off food without a barcode is not in it ("left_out_no_barcode"): nearly all of
     them are restaurant dishes, many with wrong numbers. Good: about 33,000, a few thousand more or less. In that build
     32,484 of the 488,556 were such foods; today's rules find some hundreds more. More than one in ten: the report ends
     with STOP.
     Read "left_out_brands", the 40 most common brands among them; "(no brand)" stands for the foods without one. Good:
     nearly all are restaurants. Stop: many are brands of packaged foods.
     Then read "foods_with_a", the foods of the list that have a name in each place. Good: most of USDA's have a maker,
     most of Open Food Facts' a brand. Stop: a 0 in any place, or fewer than half for one of these two.
     Then read "servings", the foods of the list by their label serving. "kept" is how many show one, such as 1 bottle
     (414 ml); each "null" is why the others show 100 g. Good: "kept" is more than 400,000 for USDA (409,243 in that
     build) and more than 45,000 for Open Food Facts (one in ten). Stop: fewer for one of the two. Tell the operator
     both numbers before step 8. Nobody has counted a whole Open Food Facts list yet: of the 257 everyday foods recorded
     in this repo, 173 are kept.
  4. Read "pack_names", the 40 most common names on USDA's packs. Good: each is a brand. For one that only says there
     is no brand, do step 5. Then count KIRKLAND alone among USDA's foods; a search for "kirkland signature" misses it:
       gzip -dc brand-foods.jsonl.gz | grep '^{"source_key":"usda' |
         grep -ioE '"brand":"kirkland( signature)?[",]' | tr -d '",' | sort -f | uniq -ci
     Stop: kirkland has more than two foods for every ten of KIRKLAND SIGNATURE. The operator decides if the load goes
     on. Good: fewer, or no line for it (13 for 97 in USDA's file of 2026-10-29).
  5. Read "no_brand_names", the names still in the list made only of words such as no, none and brand. Good: [ ], real
     brands, or names you decided to leave. For each other name, look at its foods and their maker first. In both lines
     below, put what the report prints between the quotes in place of no name. The first line shows ten foods, those of
     Open Food Facts (off) before those of USDA. The second counts the foods of each maker, in every spelling.
     Its foods:
       gzip -dc brand-foods.jsonl.gz | tail -n +2 | grep -iwF -- 'no name' | head
       gzip -dc brand-foods.jsonl.gz | grep -iwF -- 'no name' | grep -oE '"brand":.*,"category"' | sort | uniq -c
     Is this name, alone, a brand that one of these makers sells?
     - Yes, a real brand (No Name and No Brand are shops' own labels), or no food is shown, or you are not sure: leave
       it. One that stays only looks odd; a real brand that goes is lost to the client.
     - No, it only says there is no brand, as N/A and NONE do: copy its line from the report into this file, under the
       line "# PASTE HERE", with a comma at its end. That takes out this name, as it is written, in this place only.
     When you copied a line, go back to step 2. The operator puts the changed file into the repo before step 8.
  6. Read "read_as_no_brand", the names that are already out of the list. Good: each only says there is no brand, or
     holds no letter (***). Stop: one that may be a real brand, or a line that says NOT TEXT.
  7. Check the file; this writes nothing. The operator gives you <url>:
       npx ts-node --transpile-only scripts/load-brand-foods.ts brand-foods.jsonl.gz --database-url '<url>' --dry-run
     Good: the two counts of "rows" (step 3), "0 already in brand_foods" and "nothing written". Stop: FAILED.
  8. The load, on the owner's word: the same line with --confirm in place of --dry-run. It prints three lines, then
     nothing for some minutes; it is done when the line "brand_foods after" is there. Good: every row is "inserted",
     and that last line has the rows that step 7 checked. Stop: another number.
     If it ends before that last line (FAILED, a lost connection, a closed computer), either every row is written or
     none: every row when the line "loaded" is there. Do step 8 again. Good is then: every row "inserted"; or 0
     inserted, 0 updated and every row "unchanged", when the first run had written them. Stop: FAILED again, or another
     number.
  9. Wait 24 hours before you judge the food search. It keeps each answer that long (SEARCH_CACHE_KEY_PREFIX in
     src/food/food.service.ts), so a search made before the load can miss the list's foods for up to a day.
  A wrong name seen after the load: tell the operator; then list it (step 5) and do steps 2, 7 and 8 again.
  Good this time: step 7 says 0 new; step 8 says 0 inserted, and about as many updated as the name has foods. A food
  that a client logged from the list before that keeps the name it had.
  To go back: stop and tell the operator. On the owner's word the table brand_foods is emptied; no other table points at
  it. Food search may show its foods for up to 24 hours more.

The OFF-only cut (ODbL): the list's Open Food Facts rows alone, the part to share on request:
  python3 scripts/brand-foods/build.py --off-only brand-foods.jsonl.gz brand-foods-off.jsonl.gz

File: gzip (mtime 0) of JSON lines. Line 1 describes the build: each input's name, URL, date, sha256 and bytes,
rows per source, rows left out per rule (an impossible amount's rows also by source and field), the label servings
kept and dropped by reason, the 40 most common USDA pack names (pack_names: name, foods), the names that say there is
no brand (no_brand_names: name, foods, where it stands), the brand cells that gave none (read_as_no_brand, the same
way), and the size report's fixed part. Every other line is one food, sorted by source_key:
  source_key ("usda-branded:<fdcId>" or "off:<code>"), barcode (digits, as GTIN-14: leading zeros added to 14;
  null when the code is not 8 to 14 digits once leading zeros go: such a USDA row stays, such an Open Food Facts row is
  left out, and so is one that dish_number finds), name,
  brand (a USDA row's: the name on the pack, brandName then subbrandName, then its maker; see
  usda_brand; an Open Food Facts row's: the first of its brands that
  is a name; one in NO_BRAND is read as no brand), category, calories, protein_g,
  carbs_g, fat_g, saturated_fat_g, fiber_g, sugar_g, sodium_mg (per 100 g, or 100 ml), serving_description and
  serving_size_grams (the label serving, in ml for an ml product, whose description then says ml; null and null
  unless the label's own calories for it agree within 10% with calories x serving / 100, or when the serving is
  under 0.05 g or ml, which would store 0; an Open Food Facts row's export has no calories per serving: off_portion
  says when its figures show them), energy_from (the figure calories came
  from), source_file_date (the input's date: USDA's from its file name, Open Food Facts' from its gzip header).
Numbers and rounding are scripts/usda-foods/build.py's (the live import's): each figure to 0.1 (JavaScript
Math.round, halves up), calories and sodium to a whole number, a zero fibre, sugar or sodium stored as null.

Kept: USDA rows sold in the US and not discontinued; Open Food Facts rows tagged en:united-states. Left out and
counted: no name; no calories; no protein, carbohydrate or fat figure (never read as 0 g); over 940 kcal per 100 g;
numbers src/food/food-truth.ts refuses; an impossible amount BRAND-TABLE-BE's loader refuses (a written sodium over
100,000 mg, or sugar, saturated fat or fibre over 100 g; an amount at the limit is kept); a name over 500 characters
(JavaScript's length, in UTF-16 units, as that loader counts it). Then one row per code and per barcode, all from one
source: within a source the newest stays (USDA publicationDate, OFF last_modified_t, then the later line) and the
older is counted out; on a barcode in both sources the USDA row stays and the OFF row is counted out. Last, an Open Food
Facts row without a barcode is counted out. A packaged food has one; of the 248 such rows recorded for
growth-project-backend#1343, 247 are restaurant dishes under a number of 15 to 30 digits, many with the numbers of one
item, or broken ones, in place of those of 100 g. Seven more of the same kind had 13 or 14 digits (see dish_number).
"""
import csv
import gzip
import hashlib
import html
import io
import json
import math
import os
import re
import resource
import sqlite3
import sys
import tempfile
import time
import zipfile

USDA, OFF = 'usda-branded', 'off'
USDA_URL = 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_{date}.zip'
OFF_URL = 'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz'
LICENCE = {USDA: 'public domain (CC0 1.0)', OFF: 'ODbL 1.0 (contents DbCL 1.0)'}
US_MARKETS = {'United States', 'US'}
# USDA nutrient ids (scripts/usda-foods/build.py): kcal figures in the live import's order, then kJ.
KCAL_IDS, KJ_ID = ('1008', '2047', '2048'), '1062'
PROTEIN, FAT, CARBS, FIBER, SODIUM, SATURATED = '1003', '1004', '1005', '1079', '1093', '1258'
SUGARS, ALCOHOL, POLYOLS = ('2000', '1063'), '1018', '1086'
UNITS = {'g': 'g', 'GRM': 'g', 'GM': 'g', 'ml': 'ml', 'MLT': 'ml'}
# How the portion of an Open Food Facts food is read and proven (off_portion). A US label rounds the numbers of a
# portion to these steps, or to wider ones (21 CFR 101.9(c)): 5 kcal, 1 g of protein or carbohydrate, 0.5 g of fat.
# The last number is the calories in a gram.
LABEL_STEPS = (('energy-kcal_100g', 5, 0), ('proteins_100g', 1, 4), ('carbohydrates_100g', 1, 4), ('fat_100g', 0.5, 9))
BY_LUCK = 0.01  # figures that would fit one in a hundred amounts, or more, prove no portion
SHOWS_LITTLE = 0.3  # a figure that alone fits three in ten amounts, or a whole one: the calories say how to read it
AMOUNT = re.compile(r'(?<![\d.,])(?<!\d/)(\d+ ?[x\u00d7] ?)?(\d+(?:[.,]\d+)?) ?(ml|gr?|grams?|oz|fl\.? ?oz)\b', re.I)
AMOUNTS = {'m': ('ml', 1), 'g': ('g', 1), 'o': ('g', 28.349523125), 'f': ('ml', 29.5735295625)}  # in g or ml
A_DRINK = re.compile(r'\bbottles?\b|(?<![a-z])fl\b', re.I)  # these words mean ml, also when a person typed g
OVER = 1.06  # a portion may read 6% over the pack: "11 oz" often stands for 11 fl oz, 330 ml on a label, not 312 g
OTHER_AMOUNT = 'the source counts another amount as the serving'
MANY_KCAL = 1500  # a "portion" of this many calories or more is a pack (12 bottles) or a slip of the pen
MAX_WORDS = 60  # longer words of a portion are left out, its amount stays: the loader takes 200
# src/food/food-truth.ts:7-20 (read, never changed): the caps and the energy check.
MAX_KCAL, MAX_MACRO, GAP_SHARE, GAP_KCAL, FIBRE_KCAL, POLYOL_KCAL = 900, 100, 0.3, 40, 2, 3
SERVING_SHARE = 0.10
NO_NAME, NO_KCAL, NO_MACRO = 'no name', 'no calories', 'no protein, carbohydrate or fat figure'
OVER_CAP, NOT_TRUE = 'over 940 kcal per 100 g', 'numbers food-truth.ts refuses'
OLDER, IN_USDA = 'an older row on the same code or barcode', 'barcode kept from USDA Branded'
NO_SERVING, OVER_PACK = 'the source states no serving', 'serving larger than the pack'
MANY = f'serving of {MANY_KCAL:,} kcal or more'
NOT_IN_UNITS, NOT_SHOWN = 'serving not in g or ml', "the figures are not a label's numbers for this serving"
NO_BARCODE = 'no barcode'  # an Open Food Facts row only: a restaurant dish, nearly always
# BRAND-TABLE-BE's loader (scripts/load-brand-foods.ts) refuses these per 100 g; the written (rounded) amount is judged.
IMPOSSIBLE = 'an impossible amount: sodium over 100,000 mg, or sugar, saturated fat or fibre over 100 g'
LIMITS = (('sodium_mg', 100000), ('sugar_g', 100), ('saturated_fat_g', 100), ('fiber_g', 100))
LONG_NAME, MAX_NAME = 'a name over 500 characters', 500
MAX_BRAND = 500  # the loader's limit for a brand, counted as js_length counts
# What a whole list holds: the build of growth-project-backend#1291, 2026-12-11.
EXPECTED = {USDA: 414509, OFF: 488556}
LABEL = {USDA: 'USDA', OFF: 'Open Food Facts'}
# Where a brand cell stands, as the report says it.
PACK, MAKER, OFF_BRAND = 'USDA pack name', 'USDA maker', 'Open Food Facts brand'
# Names that are read as no brand. A name alone goes in every place, in any letter case and with any marks at its two
# ends, but not with other marks inside: 'N/A' takes n/a and (N/A), never N.A. A line of the report takes that name, as
# it is written there, in that place only. Each name alone was seen in the data (read 2026-12-22): the first as the
# brandName of fdcId 2672037, the brandOwner of 1028841 and an Open Food Facts brand, the second as the brandOwner of
# 2182820, the last two as Open Food Facts brands.
NO_BRAND = (
    'Not a branded item', 'No Brand Owner supplied for New Zealand Data', 'N/A', 'Unknown',
    # PASTE HERE (step 5), one line of the report each, with a comma at its end, such as ["NONE", 12, "USDA maker"],
    # 12-30, the list of USDA's file of 2026-10-29 and Open Food Facts' of 2026-12-28.
    ["UNBRANDED", 90, "USDA pack name"], ["unbranded", 2, "USDA pack name"], ["NON-BRANDED", 1, "USDA pack name"],
    ["nan", 33, "USDA pack name"], ["NAN", 1, "USDA pack name"], ["NO BRAND", 23, "USDA pack name"],
    ["#NAME?", 6, "USDA pack name"], ["NA", 2, "USDA pack name"], ["N\\A", 1, "USDA pack name"],
    ["NO MANUFACTURER", 16, "USDA maker"],
    ["Generic", 12, "Open Food Facts brand"], ["generic", 1, "Open Food Facts brand"],
    ["None", 6, "Open Food Facts brand"], ["TBD", 4, "Open Food Facts brand"],
    ["Store Brand", 3, "Open Food Facts brand"], ["Sans marque", 2, "Open Food Facts brand"],
    ["NA", 1, "Open Food Facts brand"], ["Not available", 1, "Open Food Facts brand"],
    ["Unbranded", 1, "Open Food Facts brand"], ["Unknown Brand", 1, "Open Food Facts brand"],
    ["undefined", 1, "Open Food Facts brand"],
)
# A name made only of these words may say there is no brand: the report lists it for a person, and it stays in the row.
NO_BRAND_WORDS = set(
    'a applicable assigned available blank brand branded brands company data empty found generic given information '
    'item items known label listed maker manufacturer marca marque misc miscellaneous missing n na name nan nil no '
    'nobrand nom non noname none not null other own owner private product products provided sans sin specified stated '
    'store supplied tbd test un unbranded undefined unknown unspecified various without'.split())
NOT_TEXT = 'NOT TEXT, such as '
PACK_NAMES = 40  # how many pack names, and brands left out, the report lists, for a person to read before the load
LOOK_FOR = {
    'left_out_brands': 'The 40 most common brands among the Open Food Facts foods left out for no barcode, and their '
                       'foods. Nearly all should be restaurants (step 3).',
    'pack_names': 'The 40 most common USDA pack names and their foods. Look for a name that only says there is no '
                  'brand, and at the count of KIRKLAND alone beside KIRKLAND SIGNATURE (step 4).',
    'no_brand_names': 'Every name in the list, at any count, made only of words such as no, none and brand. Look at '
                      'its foods and their maker first (step 5). One that only says there is no brand, as N/A and NONE '
                      'do, goes into NO_BRAND in build.py, then build again. A real brand (No Name, No Brand) stays.',
    'read_as_no_brand': 'Every brand cell that gave no brand though it was not empty: these names are out of the list. '
                        'One that may be a real brand, or NOT TEXT: stop and tell the operator (step 6).',
}
STEPS = 'The steps are at the top of scripts/brand-foods/build.py.'


def js_round(x):
    """JavaScript Math.round: halves go up (Python's round() goes to even)."""
    return math.floor(x + 0.5)


def tenth(x):
    """The live import's getNutrient: Math.round(value * 10) / 10."""
    return js_round(x * 10) / 10


def js_length(text):
    """JavaScript's string length, as the loader counts a name: UTF-16 units (a character outside the BMP is two)."""
    return len(text.encode('utf-16-le', 'surrogatepass')) // 2


def barcode(code):
    """One normal form for both sources: digits as GTIN-14. None when not 8+ digits or over 14 once zeros go."""
    code = (code or '').strip()
    if not code.isdigit() or not code.isascii() or len(code) < 8 or not 1 <= len(code.lstrip('0')) <= 14:
        return None
    return code.lstrip('0').zfill(14)


def dish_number(code, name, brand):
    """Whether an Open Food Facts food is named as the restaurant dishes are, its own brand, a comma and a dish ("Taco
    Bell, Double Tostada"), under a number that is no pack's: 14 digits, or a wrong last digit. Of the 4,342 rows with a
    barcode recorded for growth-project-backend#1343 it finds seven, all dishes. The last digit alone would also take
    357 others, mostly packs with a mistyped code."""
    digits = barcode(code)
    if not digits or not brand or not name.lower().startswith(brand.lower() + ','):
        return False
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(digits))
    return digits[0] != '0' or total % 10 != 0


def calories(kcal, kj):
    """Energy kcal figures in order, else kJ / 4.184; a zero falls through, as the live import's || does."""
    for label, v in kcal:
        if v is not None and tenth(v):
            return js_round(tenth(v)), label
    if kj[1] is not None:
        return js_round(tenth(kj[1]) / 4.184), kj[0]
    return 0, next(label for label, v in kcal + [kj] if v is not None)


def within_hard_caps(kcal, protein, carbs, fat):
    """food-truth.ts withinHardCaps: real, non-negative, at most 900 kcal plus the 40 kcal margin, 100 g a macro."""
    if not all(math.isfinite(v) and v >= 0 for v in (kcal, protein, carbs, fat)):
        return False
    if kcal > MAX_KCAL + GAP_KCAL:
        return False
    return all(g <= MAX_MACRO for g in (protein, carbs, fat))


def can_be_true(row, alcohol_g, polyols_g):
    """food-truth.ts numbersCanBeTrue on a per-100 g row (the spec checks every case against the TypeScript)."""
    kcal, protein, carbs, fat = row['calories'], row['protein_g'], row['carbs_g'], row['fat_g']
    if not within_hard_caps(kcal, protein, carbs, fat):
        return False
    alcohol = max(0, alcohol_g or 0)
    listed_fibre = max(0, row['fiber_g'] or 0)
    fibre = min(carbs, listed_fibre)
    polyols = min(carbs - fibre, max(0, polyols_g or 0))
    low = 4 * protein + 9 * fat + 7 * alcohol
    high = max(low + 4 * (carbs - fibre - polyols) + FIBRE_KCAL * fibre + POLYOL_KCAL * polyols,
               low + 4 * carbs + FIBRE_KCAL * listed_fibre)
    near = lambda gap, bound: gap <= GAP_KCAL or gap <= GAP_SHARE * bound
    if kcal < low:
        return near(low - kcal, low)
    if kcal > high:
        return near(kcal - high, high)
    return True


def amount_text(value):
    return str(int(value)) if value == int(value) else ('%f' % value).rstrip('0').rstrip('.')


def label_serving(kcal, size, unit, household, label_kcal, why=None):
    """The label serving, kept only when the label's own calories for it agree with kcal x size / 100 within 10%."""
    if why:
        return None, None, why
    if label_kcal is None:
        return None, None, 'the source gives no calories per serving'
    unit = UNITS.get(unit)
    if unit is None or not size or size <= 0:
        return None, None, NOT_IN_UNITS
    if tenth(size) <= 0:
        return None, None, 'serving under 0.05 g or ml'
    expected = kcal * size / 100
    if abs(label_kcal - expected) > SERVING_SHARE * expected:
        small = ', label under 50 kcal (FDA rounds it to 5 kcal steps)' if label_kcal < 50 else ''
        return None, None, 'label calories more than 10% off' + small
    amount = amount_text(tenth(size)) + '\u00a0' + unit
    text = (f'{household} ({amount})' if unit == 'ml' else household) if household else amount
    return text, tenth(size), None


def off_portion(r):
    """The portion an Open Food Facts row states, as label_serving takes it: size, unit, words, the label's own calories
    for it, and why there is none.

    The export has no calories per serving, and the site's own figure for a serving proves nothing: it is the one per
    100 g times the serving. The proof is how the figures per 100 g are written. A person types a label's numbers for
    1 bottle (230 kcal, 42 g, 9 g, 3.5 g) and the site divides them by its 414 ml: 55.5555555555556, 10.1449275362319.
    So the portion stands only when all four figures times it land on the steps of a US label, each as near as its own
    digits allow, and fewer than one in a hundred other amounts would do that by luck. A whole number shows little: 22 g
    per 100 g fits every portion of 100 g or more. Some people divide the calories alone and type the 22 g of the label
    as it is, so there the calories decide: each whole number is read both ways, in every combination, and when one of
    them fits the calories better, the portion goes.
    It cannot prove that the person read the label right, and it can miss a number typed as it is when the calories fit
    nearly as well. The calories themselves are not doubted: they are proven only when their own digits show the amount.
    Whole calories typed as they are (150 for a bottle of 340 ml, beside numbers that are divided) read as 510 for the
    bottle. A whole number of portions (two bars for one) looks the same: the calories are right for both."""
    none = lambda why: (None, None, None, None, why)
    text = fold(r['serving_size'])
    if not text:
        return none(NO_SERVING)
    amounts = [m for m in AMOUNT.finditer(text) if not m[1]]  # "12 x 340 ml" is a pack, not a portion
    stated = min(amounts, key=lambda m: m[3][0].lower() in 'of', default=None)  # g or ml before ounces
    if stated is None:
        return none(NOT_IN_UNITS)
    amount = lambda m: float(m[2].replace(',', '.')) * AMOUNTS[m[3][0].lower()][1]
    unit, one = AMOUNTS[stated[3][0].lower()]
    size, luck, kcal, divided, readings = amount(stated), 1, None, 0, [0]
    pack = number(r['product_quantity'])
    if pack and size > pack * OVER:
        return none(OVER_PACK)
    quantity = number(r['serving_quantity'])  # the amount the site itself read in these words
    if quantity and abs(quantity - size) > 0.01 * size:
        return none(OTHER_AMOUNT)
    for column, step, energy in LABEL_STEPS:
        typed = math.nan if number(r[column]) is None else number(r[column])
        eaten = typed * size / 100
        if not math.isfinite(eaten):  # no figure, or one so large that rounding it would stop the build
            return none(NOT_SHOWN)
        label = js_round(eaten / step) * step
        digits = len(r[column].partition('.')[2].rstrip('0'))
        near = max(0.5 * 10 ** -digits * size / 100, 0.01)
        if abs(eaten - label) > near:
            return none(NOT_SHOWN)
        luck *= min(1, 2 * near / step) if label else 1  # a zero fits every amount
        kcal = label if kcal is None else kcal
        divided += energy * eaten
        ways = (eaten, typed) if not digits or 2 * near >= SHOWS_LITTLE * step else (eaten,)
        readings = [total + energy * way for total in readings for way in ways]
    if luck >= BY_LUCK or kcal >= MANY_KCAL or min(abs(total - kcal) for total in readings) < abs(divided - kcal):
        return none(MANY if kcal >= MANY_KCAL else NOT_SHOWN)
    # The words without the amount, which label_serving or the last line writes: "1 bottle (414 ml)", "1 bar (60 g)".
    # The bracket that holds the amount goes whole, so that "(1.41 oz / 40 g)" leaves no scraps.
    same = lambda m: m[2] == stated[2]
    words = re.sub(r'[(\[][^()\[\]]*[)\]]?', lambda b: ' ' if any(map(same, AMOUNT.finditer(b[0]))) else b[0], text)
    if one == 1:
        words = AMOUNT.sub(lambda m: '' if same(m) else m[0], words)
    marks = ' ,;:/|=-'
    household = re.sub(r' (?=[)\]])', '', ' '.join(words.split())).strip(marks)
    household = re.sub(r'(?i)^\(([^()]*)\)$|^or | or$|\b(?:about|approx\.?)$', r'\1', household).strip(marks)
    if not re.search(r'[^\W\d_]', household) or len(household) > MAX_WORDS:
        household = ''
    size = size if one == 1 else js_round(size)
    # Typed g become ml for a drink, but not beside fluid ounces of another amount: 1 fl oz of honey weighs 42 g.
    if one == 1 and A_DRINK.search(text) and all(
            abs(amount(m) - size) <= (OVER - 1) * size for m in amounts if m[3][0] in 'fF'):
        unit = 'ml'
    if unit == 'g' and household:
        household += f' ({amount_text(tenth(size))}\u00a0g)'
    return size, unit, household, kcal, None


def make_row(f, counts, serving, examples, by_field):
    """Every rule that sets a kept row's numbers or serving, the same for both sources. None when left out."""
    if not f['name']:
        return count(counts, NO_NAME)
    if all(v is None for _, v in f['kcal'] + [f['kj']]):
        return count(counts, NO_KCAL)
    if any(f[m] is None for m in ('protein', 'carbs', 'fat')):
        return count(counts, NO_MACRO)
    kcal, energy_from = calories(f['kcal'], f['kj'])
    optional = lambda v: tenth(v) or None if v is not None else None
    sodium = tenth(f['sodium_mg']) if f['sodium_mg'] is not None else 0
    row = {
        'source_key': f['key'], 'barcode': barcode(f['code']), 'name': f['name'], 'brand': f['brand'],
        'category': f['category'], 'calories': kcal, 'protein_g': tenth(f['protein']), 'carbs_g': tenth(f['carbs']),
        'fat_g': tenth(f['fat']), 'saturated_fat_g': tenth(f['saturated']) if f['saturated'] is not None else None,
        'fiber_g': optional(f['fiber']), 'sugar_g': next((optional(v) for v in f['sugar'] if optional(v)), None),
        'sodium_mg': js_round(sodium) if sodium else None, 'serving_description': None, 'serving_size_grams': None,
        'energy_from': energy_from, 'source_file_date': f['date'],
    }
    rule = OVER_CAP if kcal > MAX_KCAL + GAP_KCAL else None
    if rule is None and not can_be_true(row, f['alcohol'], f['polyols']):
        rule = NOT_TRUE
    over = [k for k, limit in LIMITS if rule is None and (row[k] or 0) > limit]
    if over:
        rule = IMPOSSIBLE
        for k in over:
            count(by_field, k)
    if rule is None and js_length(row['name']) > MAX_NAME:
        rule = LONG_NAME
    if rule:
        examples.setdefault(rule, []).append({k: row[k] for k in ('source_key', 'calories', 'protein_g', 'carbs_g',
                                                                   'fat_g', 'fiber_g', *over)}
                                              | {'alcohol_g': f['alcohol'], 'polyols_g': f['polyols']})
        return count(counts, rule)
    text, grams, why = label_serving(kcal, *f['serving'])
    row['serving_description'], row['serving_size_grams'] = text, grams
    f['portion'] = 'kept' if why is None else 'null: ' + why
    count(serving, f['portion'])
    return row


def count(counts, key):
    counts[key] = counts.get(key, 0) + 1


def fold(text):
    """A source cell with its spaces folded; empty when it is not text. A zero character and half an emoji are dropped:
    Postgres stores no zero character, and a UTF-8 file holds no half. The marks of a web page become the letters they
    stand for (6&quot; is 6"), twice, since some cells hold them twice (Lay&amp;#039;s)."""
    for _ in range(2 if isinstance(text, str) else 0):
        text = re.sub(r'&#?\w+;', lambda mark: html.unescape(mark[0]), text)
    return ' '.join(re.sub('[\0\ud800-\udfff]', '', text).split()) if isinstance(text, str) else ''


def words(text):
    """Lower-case runs of letters and digits, as the food search reads words (food-stores.ts storeWords)."""
    return re.findall(r'[^\W_]+', text.lower())


def cut(text, limit):
    """The first whole words of text that fit in limit characters."""
    while text and js_length(text) > limit:
        text = text.rpartition(' ')[0]
    return text


def bare(name):
    """A name in small letters without the marks at its two ends: (N/A) and n/a are the same, N.A. is another."""
    return re.sub(r'^[\W_]+|[\W_]+$', '', name).lower()


EVERYWHERE = {bare(e) for e in NO_BRAND if isinstance(e, str)}
IN_PLACE = {(e[0], e[-1] if isinstance(e[-1], str) else PACK) for e in NO_BRAND if not isinstance(e, str)}


def brand_text(cell, place):
    """A brand cell, spaces folded; empty when NO_BRAND has it, or it holds no letter or digit."""
    name = fold(cell)
    return '' if not words(name) or bare(name) in EVERYWHERE or (name, place) in IN_PLACE else name


def gave_none(cells, brand):
    """Each (cell, place) that was not empty and gave the food no brand, for the report: its name and its place."""
    return [(fold(cell) or NOT_TEXT + json.dumps(cell)[:60], place) for cell, place in cells
            if not (cell is None or cell in ([], {}) or isinstance(cell, str) and not cell.strip())
            and not (brand and brand_text(cell, place))]


def says_none(name):
    """Whether a brand cell is made only of words that say there is no brand, for the report."""
    return name != '' and set(words(name)) <= NO_BRAND_WORDS


def pack_names(first, second):
    """The name on the pack: brandName then subbrandName ('KIRKLAND SIGNATURE'), and the part to use when that is
    too long. A subbrandName with no word of its own adds nothing; one that repeats the brandName is used alone. Two
    parts that together say there is no brand ('NOT A', 'BRANDED ITEM') are no name."""
    if not first or not second:
        return first or second, first or second
    if set(words(second)) <= set(words(first)):
        return first, first
    return brand_text(second if holds(second, first) else f'{first} {second}', PACK), first


def holds(text, part):
    """Whether text holds part's words in a row."""
    return f' {" ".join(words(part))} ' in f' {" ".join(words(text))} '


def pack_and_maker(name, maker, pack):
    """The pack name, then the maker; the maker alone when the food's name holds the pack's words in a row or the maker
    holds every one; the pack name alone when there is no maker or it holds the maker's words in a row."""
    pack = pack.strip(' ,')
    if not maker or not pack:
        return pack or maker
    if holds(name, pack) or set(words(pack)) <= set(words(maker)):
        return maker
    return pack if holds(pack, maker) else f'{pack}, {maker}'


def usda_brand(name, maker, packs):
    """A USDA row's brand: 'KIRKLAND SIGNATURE, Costco Companies Inc.' Over MAX_BRAND the subbrandName goes first, then
    the last words of the brandName, never the maker (food-stores.ts looks for "costco" in the brand)."""
    maker = cut(maker, MAX_BRAND)
    for pack in packs:
        brand = pack_and_maker(name, maker, pack)
        if js_length(brand) <= MAX_BRAND:
            return brand or None
    room = MAX_BRAND - (js_length(maker) + 2 if maker else 0)
    return pack_and_maker(name, maker, cut(packs[-1], room)) or None


def number(v):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def one_file(path, suffixes):
    """The download itself, or the one cut file in a fixture folder."""
    if not os.path.isdir(path):
        return path
    names = sorted(n for n in os.listdir(path) if n.endswith(suffixes))
    if len(names) != 1:
        sys.exit(f'{path}: want one {"/".join(suffixes)} file, found {names}')
    return os.path.join(path, names[0])


def file_facts(path, source, date, url):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return {'source': source, 'name': os.path.basename(path), 'url': url, 'date': date, 'sha256': h.hexdigest(),
            'bytes': os.path.getsize(path), 'licence': LICENCE[source]}


def name_date(path):
    m = re.search(r'(\d{4}-\d{2}-\d{2})', os.path.basename(path))
    return m.group(1) if m else None


def usda_food(d, date, counts):
    """One USDA food, read for make_row; None when it is discontinued or not sold in the US (counted)."""
    if d.get('discontinuedDate'):
        return count(counts, 'discontinued')
    if d.get('marketCountry') not in US_MARKETS:
        return count(counts, 'not sold in the US')
    n = {}
    for x in d.get('foodNutrients') or []:
        if number(x.get('amount')) is not None:
            n.setdefault(str(x['nutrient']['id']), number(x['amount']))
    name, maker = fold(d.get('description')), brand_text(d.get('brandOwner'), MAKER)
    parts = [brand_text(d.get(k), PACK) for k in ('brandName', 'subbrandName')]
    packs = pack_names(*parts)
    brand = usda_brand(name, maker, packs)
    # Two parts that only together say there is no brand are one name.
    cells = [' '.join(parts)] if all(parts) and not packs[0] else [d.get('brandName'), d.get('subbrandName')]
    # The report looks at the whole pack name; at each part of it ('NONE' behind 'KIRKLAND') when the whole is a name.
    seen = parts if packs[0] and not says_none(packs[0]) else packs[:1]
    m, day, y = (d.get('publicationDate') or '0/0/0').split('/')
    return {
        'key': f'{USDA}:{d["fdcId"]}', 'code': d.get('gtinUpc'), 'name': name,
        'brand': brand, 'pack': packs[0] or None, 'maker': maker or None,
        'unsure': [(p, PACK) for p in seen if says_none(p)] + [(maker, MAKER)] * says_none(maker),
        'gone': gave_none([(d.get('brandOwner'), MAKER)] + [(c, PACK) for c in cells], brand),
        'category': fold(d.get('brandedFoodCategory')) or None,
        'kcal': [(i, n.get(i)) for i in KCAL_IDS], 'kj': (KJ_ID, n.get(KJ_ID)),
        'protein': n.get(PROTEIN), 'carbs': n.get(CARBS), 'fat': n.get(FAT), 'saturated': n.get(SATURATED),
        'fiber': n.get(FIBER), 'sugar': [n.get(i) for i in SUGARS], 'sodium_mg': n.get(SODIUM),
        'alcohol': n.get(ALCOHOL), 'polyols': n.get(POLYOLS),
        'serving': (number(d.get('servingSize')), d.get('servingSizeUnit'), fold(d.get('householdServingFullText')),
                    number(((d.get('labelNutrients') or {}).get('calories') or {}).get('value'))),
        'date': date, 'rank': f'{int(y):04d}-{int(m):02d}-{int(day):02d}',
    }


def off_food(r, date, counts):
    """One Open Food Facts product, read for make_row; None when not tagged en:united-states (counted)."""
    if 'en:united-states' not in (r['countries_tags'] or '').split(','):
        return count(counts, 'not sold in the US')
    v = lambda k: number(r[k])
    times = lambda k, x: v(k) * x if v(k) is not None else None
    before = []
    for cell in (r['brands'] or '').split(','):
        if brand := brand_text(cell, OFF_BRAND):
            break
        before.append((cell, OFF_BRAND))
    name = fold(r['product_name'])
    return {
        'key': f'{OFF}:{r["code"]}', 'code': None if dish_number(r['code'], name, brand) else r['code'], 'name': name,
        'brand': brand or None, 'maker': brand or None,  # the report counts it as it counts USDA's makers
        'unsure': [(brand, OFF_BRAND)] * says_none(brand), 'gone': gave_none(before, brand),
        'category': fold(r['main_category_en']) or None,
        'kcal': [('energy-kcal_100g', v('energy-kcal_100g'))], 'kj': ('energy_100g', v('energy_100g')),
        'protein': v('proteins_100g'), 'carbs': v('carbohydrates_100g'), 'fat': v('fat_100g'),
        'saturated': v('saturated-fat_100g'), 'fiber': v('fiber_100g'), 'sugar': [v('sugars_100g')],
        # The live import's OFF rules: sodium in g x 1000; alcohol % by volume x 0.789 g a ml.
        'sodium_mg': times('sodium_100g', 1000), 'alcohol': times('alcohol_100g', 0.789),
        'polyols': v('polyols_100g'), 'serving': off_portion(r),
        'date': date, 'rank': f'{int(v("last_modified_t") or 0):012d}',
    }


def usda_foods(path, counts):
    """USDA's Branded JSON: one food a line inside {"BrandedFoods": [ ... ]} (the last line also closes the list)."""
    path = one_file(path, ('.zip', '.jsonl'))
    date = name_date(path) or sys.exit(f'{path}: no date in the file name (USDA names each download by date)')
    facts = file_facts(path, USDA, date, USDA_URL.format(date=date))
    if path.endswith('.zip'):
        z = zipfile.ZipFile(path)
        raw = z.open(next(n for n in z.namelist() if n.endswith('.json')))
    else:
        raw = open(path, 'rb')
    decode = json.JSONDecoder().raw_decode
    with raw:
        for line in io.TextIOWrapper(raw, encoding='utf-8'):
            if not line.startswith('{"') or line.startswith('{"BrandedFoods"'):
                continue
            if (f := usda_food(decode(line)[0], date, counts)) is not None:
                yield f
    yield facts


def off_foods(path, counts):
    """The Open Food Facts CSV export: tab-separated, a header line, then one product a line."""
    path = one_file(path, ('.gz', '.tsv'))
    if path.endswith('.gz'):
        with open(path, 'rb') as f:
            mtime = int.from_bytes(f.read(8)[4:8], 'little')
        date = time.strftime('%Y-%m-%d', time.gmtime(mtime)) if mtime else None
        raw = gzip.open(path, 'rb')
    else:
        date, raw = name_date(path), open(path, 'rb')
    facts = file_facts(path, OFF, date, OFF_URL)
    csv.field_size_limit(1 << 30)
    with raw:
        for r in csv.DictReader(io.TextIOWrapper(raw, encoding='utf-8', newline=''), delimiter='\t'):
            if (f := off_food(r, date, counts)) is not None:
                yield f
    yield facts


def postgres_estimate(rows, text, numbers):
    """BRAND-TABLE-BE's table and indexes in Postgres, estimated from the rows (the method is in the result)."""
    page, usable = 8192, 8168
    pages = lambda b, full=1.0: math.ceil(b / (usable * full)) * page
    # Per row: a 32-byte tuple header with its null bitmap, a 16-byte uuid id, a 4-byte date, 8 bytes of
    # alignment and a 4-byte line pointer; then each text value (its bytes and a 1-byte length), 8 bytes a number.
    heap = pages(rows * (32 + 16 + 4 + 8 + 4) + sum(text.values()) + 8 * numbers)
    btree = lambda key_bytes: pages(rows * (8 + 8 + 4) + key_bytes, 0.9)
    indexes = {'id': btree(16 * rows), 'source_key': btree(text.get('source_key', 0)),
               'barcode': btree(text.get('barcode', 0))}
    search = [pages(2 * text.get('name', 0)), pages(3 * text.get('name', 0))]
    return {
        'method': 'heap: per row a 32-byte tuple header with its null bitmap, a 16-byte uuid id, a 4-byte date, 8 '
                  'bytes of alignment and a 4-byte line pointer, plus each text value (its bytes and a 1-byte length) '
                  'and 8 bytes per number present, over 8,168 usable bytes of each 8 KB page; each b-tree index '
                  '(id, source_key, barcode): 20 bytes a row plus its key bytes, pages 90% full; a name search index '
                  '(trigram GIN) taken as 2 to 3 times the name bytes. TOAST, free space and visibility maps left '
                  'out (each under 1%).',
        'heap_bytes': heap, 'btree_index_bytes': indexes, 'name_search_index_bytes': search,
        'total_bytes': [heap + sum(indexes.values()) + s for s in search],
    }


def write_list(out_path, header, lines):
    with open(out_path, 'wb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0, compresslevel=9) as gz:
        gz.write((json.dumps(header, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8'))
        for line in lines:
            gz.write(line.encode('utf-8') + b'\n')
    return os.path.getsize(out_path)


def tally(db, column):
    """[name, foods, place] for the names in this column of the rows, most foods first. Cells that are not text are one
    line a place, with the first one as the example: a column of another shape is one line, not a line a food."""
    found, example = {}, {}
    for (names,) in db.execute(f"SELECT {column} FROM rows WHERE {column} <> '[]' ORDER BY rowid"):
        for key in {(example.setdefault(place, name) if name.startswith(NOT_TEXT) else name, place)
                    for name, place in json.loads(names)}:
            count(found, key)
    return sorted(((name, n, place) for (name, place), n in found.items()), key=lambda e: (-e[1], e[0], e[2]))


def what_next(rows, no_barcode):
    """The report's last line: the next step, or STOP when a source is more than ten percent away from a whole list, or
    more than one in ten Open Food Facts foods have no barcode (32,484 of 488,556 in the build of
    growth-project-backend#1291). rows: the foods found, those without a barcode among them, as that build counted."""
    far = [f'{LABEL[s].upper()} HAS {rows[s]:,} FOODS, NOT NEAR {n:,}' for s, n in EXPECTED.items()
           if abs(rows[s] - n) * 10 > n]
    if no_barcode * 10 > rows[OFF]:
        far.append(f'{no_barcode:,} OF THE {rows[OFF]:,} FOODS OF {LABEL[OFF].upper()} HAVE NO BARCODE, MORE THAN ONE '
                   'IN TEN')
    return f'STOP: {"; ".join(far)}. TELL THE OPERATOR. {STEPS}' if far else f'Next: step 3. {STEPS}'


def print_report(facts, lists, then):
    """One JSON object laid out to be read: each fact on its line, then each list of names, one name a line with its
    count, under a line that says what to look for, then what comes next."""
    parts = [f'"{k}": {json.dumps(v)}' for k, v in facts.items()]
    for key, names in lists.items():
        lines = ','.join('\n  ' + json.dumps(n, ensure_ascii=False) for n in names)
        parts += [f'"{key}_look_for": {json.dumps(LOOK_FOR[key])}', f'"{key}": [{lines}' + ('\n]' if names else ']')]
    parts.append(f'"next": {json.dumps(then)}')
    sys.stdout.reconfigure(encoding='utf-8')
    print('{\n' + ',\n'.join(parts) + '\n}')


def off_only(list_path, out_path):
    """ODbL: the list's Open Food Facts rows alone, with their own line 1."""
    with gzip.open(list_path, 'rt', encoding='utf-8') as f:
        files = [x for x in json.loads(f.readline())['files'] if x['source'] == OFF]
        rows = sum(1 for line in f if line.startswith('{"source_key":"off:'))
    cut = {
        'about': 'The Open Food Facts rows of the brand list alone (ODbL 1.0: the OFF-derived part, shared on '
                 'request). Made by scripts/brand-foods/build.py --off-only; do not edit by hand.',
        'files': files, 'from_list_sha256': file_facts(list_path, OFF, None, None)['sha256'], 'rows': rows,
    }
    with gzip.open(list_path, 'rt', encoding='utf-8') as f:
        next(f)
        size = write_list(out_path, cut, (line.rstrip('\n') for line in f if line.startswith('{"source_key":"off:')))
    print(f'{rows} Open Food Facts rows -> {out_path} ({size} bytes)')


def main(argv):
    if len(argv) == 4 and argv[1] == '--off-only':
        return off_only(argv[2], argv[3])
    if len(argv) != 4:
        sys.exit('usage: build.py <usda branded json zip or folder> <off csv export or folder> <out .jsonl.gz>\n'
                 '       build.py --off-only <brand list .jsonl.gz> <out .jsonl.gz>')
    started = time.monotonic()
    left_out, serving, examples, files, by_field = {USDA: {}, OFF: {}}, {}, {}, [], {USDA: {}, OFF: {}}
    with tempfile.TemporaryDirectory() as tmp:
        db = sqlite3.connect(os.path.join(tmp, 'rows.db'))
        db.execute('CREATE TABLE rows (source_key TEXT, source TEXT, barcode TEXT, rank TEXT, line TEXT, pack TEXT, '
                   'maker TEXT, unsure TEXT, gone TEXT, portion TEXT)')
        for source, reader, path in ((USDA, usda_foods, argv[1]), (OFF, off_foods, argv[2])):
            for seq, f in enumerate(reader(path, left_out[source])):
                if 'sha256' in f:
                    files.append(f)
                elif row := make_row(f, left_out[source], serving, examples, by_field[source]):
                    db.execute('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', (
                        row['source_key'], source, row['barcode'], f'{f["rank"]} {seq:010d}',
                        json.dumps(row, ensure_ascii=False, separators=(',', ':')), f.get('pack'),
                        f.get('maker'), json.dumps(f['unsure']), json.dumps(f['gone']), f['portion']))
        db.execute('CREATE INDEX by_barcode ON rows (source, barcode, rank)')
        db.execute('CREATE INDEX by_key ON rows (source_key, rank)')
        # One row per code and per barcode within a source: the newest (USDA publicationDate, OFF last_modified_t,
        # then the later line) stays. (The 2026-12-08 OFF export lists some codes twice.)
        for source in (USDA, OFF):
            left_out[source][OLDER] = sum(db.execute(
                f'DELETE FROM rows WHERE source = ? AND {col} IS NOT NULL AND EXISTS (SELECT 1 FROM rows r WHERE '
                f'r.source = rows.source AND r.{col} = rows.{col} AND r.rank > rows.rank)', (source,)).rowcount
                for col in ('source_key', 'barcode'))
        # A barcode in both sources keeps the USDA row: all of a row's fields come from one source.
        left_out[OFF][IN_USDA] = db.execute(
            'DELETE FROM rows WHERE source = ? AND barcode IN (SELECT barcode FROM rows WHERE source = ? AND barcode '
            'IS NOT NULL)', (OFF, USDA)).rowcount
        out_brands = db.execute("SELECT COALESCE(maker, '(no brand)') AS brand, COUNT(*) FROM rows WHERE source = ? "
                                'AND barcode IS NULL GROUP BY brand ORDER BY COUNT(*) DESC, brand LIMIT ?',
                                (OFF, PACK_NAMES)).fetchall()
        # The last rule, so that these rows and the list's add up to what the build of #1291 counted.
        left_out[OFF][NO_BARCODE] = db.execute('DELETE FROM rows WHERE source = ? AND barcode IS NULL', (OFF,)).rowcount
        per_source = {USDA: 0, OFF: 0} | dict(db.execute('SELECT source, COUNT(*) FROM rows GROUP BY source'))
        for source, path in ((USDA, argv[1]), (OFF, argv[2])):
            if not per_source[source]:
                sys.exit(f'STOP: no food from {LABEL[source]} ({path}). No list is written. If there is a {argv[3]}, '
                         'it is an older list: never load it. Tell the operator.')
        packs = db.execute('SELECT pack, COUNT(*) FROM rows WHERE pack IS NOT NULL GROUP BY pack '
                           'ORDER BY COUNT(*) DESC, pack LIMIT ?', (PACK_NAMES,)).fetchall()
        names = {'pack_names': packs, 'no_brand_names': tally(db, 'unsure'), 'read_as_no_brand': tally(db, 'gone')}
        named = {s: n for s, *n in db.execute('SELECT source, COUNT(pack), COUNT(maker) FROM rows GROUP BY source')}
        with_name = {PACK: named[USDA][0], MAKER: named[USDA][1], OFF_BRAND: named[OFF][1]}
        servings = {USDA: {}, OFF: {}}
        for source, portion, foods in db.execute('SELECT source, portion, COUNT(*) FROM rows GROUP BY source, portion '
                                                 'ORDER BY COUNT(*) DESC, portion'):
            servings[source][portion] = foods
        rows = lambda: (line for (line,) in db.execute('SELECT line FROM rows ORDER BY source_key'))
        text, numbers, row_bytes = {}, 0, 0
        for line in rows():
            r = json.loads(line)
            row_bytes += len(line.encode('utf-8')) + 1
            for k, v in r.items():
                if isinstance(v, str):
                    text[k] = text.get(k, 0) + len(v.encode('utf-8')) + 1
                numbers += isinstance(v, (int, float))
        total = sum(per_source.values())
        header = {
            'about': 'BRAND-LIST-BUILDER-BE (agent 203): USDA Branded Foods and Open Food Facts US packaged foods, '
                     'per 100 g (or 100 ml), for the brand table load (BRAND-TABLE-BE). Built by '
                     'scripts/brand-foods/build.py; do not edit by hand.',
            'files': files,
            'rows': total,
            'rows_per_source': per_source,
            'left_out': {s: dict(sorted(c.items())) for s, c in left_out.items()},
            'left_out_by_field': {IMPOSSIBLE: {s: dict(sorted(c.items())) for s, c in by_field.items()}},
            'serving': dict(sorted(serving.items())),
            'left_out_examples': {k: sorted(v, key=lambda e: e['source_key'])[:20] for k, v in sorted(examples.items())},
            **names,
            'size': {'rows': total, 'row_bytes': row_bytes,
                     'postgres_estimate': postgres_estimate(total, text, numbers)},
        }
        size = write_list(argv[3], header, rows())
        db.close()
    no_barcode = left_out[OFF][NO_BARCODE]
    found = per_source | {OFF: per_source[OFF] + no_barcode}
    print_report({'rows_found': found, 'rows_expected': EXPECTED, 'left_out_no_barcode': no_barcode,
                  'rows': per_source, 'foods_with_a': with_name, 'servings': servings, 'out': argv[3],
                  'gzip_bytes': size, 'row_bytes': row_bytes,
                  'peak_memory_bytes': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024,
                  'run_seconds': round(time.monotonic() - started, 1),
                  'postgres_estimate_bytes': header['size']['postgres_estimate']['total_bytes']},
                 {'left_out_brands': out_brands} | names, what_next(found, no_barcode))


if __name__ == '__main__':
    main(sys.argv)
