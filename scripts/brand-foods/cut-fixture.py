#!/usr/bin/env python3
"""BRAND-LIST-BUILDER-BE (agent 203): cut test/fixtures/brand-foods from the two downloads build.py reads.

CI never downloads them. test/brand-foods-file.spec.ts runs build.py on this cut: the lines of the foods below,
copied byte for byte (a USDA food is one JSON line; an Open Food Facts product one tab-separated line, under the
export's own header line). Each file is named with its download's date, which build.py reads. Run again:

  python3 scripts/brand-foods/cut-fixture.py FoodData_Central_branded_food_json_2026-10-29.zip \\
    en.openfoodfacts.org.products.csv.gz test/fixtures/brand-foods
"""
import gzip
import json
import os
import re
import sys
import time
import zipfile

# USDA Branded fdcIds: a label serving kept (g), one 8% off (kept) and one 17% off (null), an ml serving with and
# without a household measure (the first shares its barcode with an OFF row), a half to round up, discontinued,
# sold in New Zealand, no calories, no fat figure, numbers food-truth.ts refuses, over 940 kcal, a 7-digit code
# (no barcode), a 0.015 g sweetener tablet (a serving that rounds to 0 g), amounts the brand table refuses:
# sodium just over 100,000 mg, saturated fat over 100 g, sodium and fibre both over (one row, two fields), and
# names of 506 and 535 characters (the brand table takes 500).
USDA = ['577616', '2756265', '2757459', '577802', '2652005', '2551708', '2539726', '2182820', '662860', '2642429',
        '576900', '2416877', '540029', '2316052', '1891904', '2425895', '944354', '2487074', '2460440']
# Open Food Facts codes: halves to round up, a product sold only in France, the USDA row's barcode with another
# leading zero, two codes for one barcode, one code listed twice, kJ without kcal, wine (alcohol), no name, no
# protein figure, numbers food-truth.ts refuses, no calories, a 16-digit code (no barcode); sodium, sugar and fibre
# over the brand table's limits, and sodium, sugar, saturated fat and fibre at exactly the limit (kept).
OFF = ['07927429', '0005560303523', '1234500001574', '0089540521169', '0004656701320', '04656701320',
       '4260688630227', '0756702132708', '0860129002152', '9300673111181', '00172217', '02491721', '8801223100254',
       '6558892365588927', '00000749', '0011110088154', '0092825245049', '0020652005123', '00010070',
       '0023249011729', '0020133465894']


def cut_usda(zip_path, out_dir):
    date = re.search(r'(\d{4}-\d{2}-\d{2})', os.path.basename(zip_path)).group(1)
    z = zipfile.ZipFile(zip_path)
    wanted, decode, lines = set(USDA), json.JSONDecoder().raw_decode, []
    with z.open(next(n for n in z.namelist() if n.endswith('.json'))) as raw:
        for line in raw:
            if line.startswith(b'{"foodClass"') and str(decode(line.decode('utf-8'))[0]['fdcId']) in wanted:
                lines.append(line)
    write(os.path.join(out_dir, 'usda-branded', f'FoodData_Central_branded_food_json_{date}.jsonl'), lines, USDA)


def cut_off(gz_path, out_dir):
    with open(gz_path, 'rb') as f:
        date = time.strftime('%Y-%m-%d', time.gmtime(int.from_bytes(f.read(8)[4:8], 'little')))
    wanted, lines = set(OFF), []
    with gzip.open(gz_path, 'rb') as raw:
        lines.append(next(raw))
        for line in raw:
            if line.split(b'\t', 1)[0].decode('utf-8') in wanted:
                lines.append(line)
    # 4260688630227 is listed twice in the export: both lines are cut.
    write(os.path.join(out_dir, 'off-us', f'en.openfoodfacts.org.products.{date}.tsv'), lines, [None, None] + OFF)


def write(path, lines, ids):
    if len(lines) != len(ids):
        sys.exit(f'{path}: found {len(lines)} of {len(ids)} lines')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.writelines(lines)


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit('usage: cut-fixture.py <usda branded json zip> <off csv export .gz> <out folder>')
    cut_usda(sys.argv[1], sys.argv[3])
    cut_off(sys.argv[2], sys.argv[3])
