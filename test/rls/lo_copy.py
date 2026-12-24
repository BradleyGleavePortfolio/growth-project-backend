import csv, gzip, json, sys
COLS = ['source_key','barcode','name','brand','category','calories','protein_g','carbs_g','fat_g','saturated_fat_g','fiber_g','sugar_g','sodium_mg','serving_description','serving_size_grams','source_file_date']
w = csv.writer(sys.stdout)
with gzip.open(sys.argv[1], 'rt', encoding='utf-8') as f:
    next(f)
    for line in f:
        r = json.loads(line)
        if r['serving_description'] is None:
            r['serving_description'], r['serving_size_grams'] = '100\u00a0g', 100
        w.writerow(['\\N' if r.get(c) is None else r[c] for c in COLS])
