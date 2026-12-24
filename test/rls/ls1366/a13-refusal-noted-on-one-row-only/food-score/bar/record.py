#!/usr/bin/env python3
"""Record saved answers for the food search bar (test/rls/food-bar.spec.ts), by test/food-score/record.py's method.
Each row of rows.json lists in `requests` the URLs its search sends at the base: taken from the spec's stub on a dry
run (the spec prints "no saved answer: <row id> <url>" for each request it cannot serve), never guessed from the
typed words, because search sends the words it parsed (food.service.ts parseFoodQuery), not always the typed ones.
usda: each USDA search answer is taken from our own USDA catalog file, prisma/data/usda-foods.jsonl.gz, as
  record.py usda does: the catalog foods the app's catalog search finds for the query, first 20, in FoodData Central's
  search answer shape. No call to USDA, no key.
off: Open Food Facts, one real call per URL, at least 4 s apart, under a plain client name, never a retry in a run.
  Only a 200 holding a list of products is saved, without the user names of the people who edited a product's page
  (PEOPLE) and without the text read off its label (LABEL: search never reads it, and it can hold the maker's address
  and phone). Any other answer is not saved: the URL goes in its row's `not_saved` with the status and the row stays
  recorded=false (printed "not recorded" by the spec). A URL whose only refusal is of 2026-12-11 is called once more
  (FOOD-BAR-ANSWERS-BE); any other refused URL is never called again. A 429 stops the run. So does a call
  that never left our own network: the source did not refuse it, so it is not noted.
  The "without outside services" row's Open Food Facts request is never called: the spec refuses it by design.
A row is recorded once every request it sends has a saved answer (its refused Open Food Facts request aside).
usage: python3 test/food-score/bar/record.py usda | off [limit-of-new-calls] [min-seconds-between-calls]"""
import json, sys, os, re, gzip, hashlib, subprocess, time, datetime, tempfile, urllib.parse

BAR = os.path.dirname(os.path.abspath(__file__))
ANS = BAR + '/answers'
ROOT = os.path.join(BAR, '..', '..', '..')
CATALOG = os.path.join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz')
USDA = 'https://api.nal.usda.gov/'
OFF = 'https://world.openfoodfacts.org/'
UA = 'food-search-test/1.0'
ASK_ONCE_MORE = '2026-12-11'
PEOPLE = re.compile(r'(creator|uploader|userid|last_(editor|modified_by|checker)'
                    r'|(editors|checkers|correctors|informers|photographers|weight?ers|teams)(_tags)?)$')
LABEL = re.compile(r'(ingredients|customer_service|producer)(_|$)')
BR = "const z=require('zlib'),fs=require('fs');const b=fs.readFileSync(process.argv[1]);const c=z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11,[z.constants.BROTLI_PARAM_LGWIN]:24,[z.constants.BROTLI_PARAM_SIZE_HINT]:b.length}});if(Buffer.compare(z.brotliDecompressSync(c),b))process.exit(3);fs.writeFileSync(process.argv[2],c);"

which = sys.argv[1]
if which not in ('usda', 'off'):
    sys.exit(__doc__)
budget = int(sys.argv[2]) if len(sys.argv) > 2 else 10**6
gap = max(4.0, float(sys.argv[3])) if len(sys.argv) > 3 else 4.0
doc = json.load(open(BAR + '/rows.json'))
rows = doc['rows']
idx_path = ANS + '/index.json'
idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {}


# ---- test/food-score/record.py:21-47, copied: the catalog search's match and order over the catalog file ----
def fold(w):  # food.service.ts words(): a plain plural folded ("eggs" -> "egg")
    if len(w) <= 3: return w
    if w.endswith('ies'): return w[:-3] + 'y'
    if w.endswith('oes'): return w[:-2]
    return w[:-1] if w.endswith('s') and not w.endswith('ss') else w
def wl(t): return [fold(w) for w in re.findall(r'[^\W_]+', t.lower())]
def catalog_answer(q, foods):
    qw = wl(q)[:8]; hits = []
    for f in foods:
        nw = wl(f['name'])
        if qw and all(w in nw for w in qw): m = 0
        elif qw and all(w in nw for w in qw[:-1]) and any(n.startswith(qw[-1]) for n in nw): m = 1
        elif q.lower() in f['name'].lower(): m = 2
        else: continue
        lead = 0 if qw and any(n.startswith(qw[0]) for n in wl(f['name'].split(',')[0])) else 1
        hits.append(((m, lead, len(f['name']), f['name'], f['fdc_id']), f))
    hits.sort(key=lambda h: h[0])
    def nut(name, unit, v): return [] if v is None else [dict(nutrientName=name, unitName=unit, value=v)]
    out = [dict(fdcId=f['fdc_id'], description=f['name'], dataType=f['data_type'], foodCategory=f['usda_category'],
        foodNutrients=nut('Energy', 'KCAL', f['calories']) + nut('Protein', 'G', f['protein_g']) +
            nut('Carbohydrate, by difference', 'G', f['carbs_g']) + nut('Total lipid (fat)', 'G', f['fat_g']) +
            nut('Fiber, total dietary', 'G', f['fiber_g']) + nut('Sugars, total including NLEA', 'G', f['sugar_g']) +
            nut('Sodium, Na', 'MG', f['sodium_mg'])) for _, f in hits[:20]]
    return json.dumps(dict(totalHits=len(hits), foods=out), separators=(',', ':')).encode()
# ---- end of the copied lines ----


def wanted(r):
    """The requests of a row that need a saved answer."""
    return [u for u in r.get('requests', []) if not (r.get('without_outside_services') and u.startswith(OFF))]

def without_people(v):
    if isinstance(v, list): return [without_people(x) for x in v]
    if isinstance(v, dict):
        return {k: without_people(x) for k, x in v.items() if not (PEOPLE.match(k) or LABEL.match(k))}
    return v

def food_facts(data):
    """The answer without PEOPLE and LABEL, or None when it is no search answer (a "busy" page sent with a 200)."""
    try: answer = json.loads(data)
    except ValueError: return None
    if not isinstance(answer, dict) or not isinstance(answer.get('products'), list): return None
    return json.dumps(without_people(answer), ensure_ascii=False, separators=(',', ':')).encode()

def save(u, data, status, ctype, extra):
    sha = hashlib.sha256(data).hexdigest()
    os.makedirs(ANS + '/bodies', exist_ok=True)
    bf = f'bodies/{sha[:16]}.br'
    if not os.path.exists(ANS + '/' + bf):
        with tempfile.NamedTemporaryFile(delete=False) as raw:
            raw.write(data)
        # Stored brotli-compressed, byte for byte (the spec decompresses and checks body_sha256).
        subprocess.run(['node', '-e', BR, raw.name, ANS + '/' + bf], check=True)
        os.unlink(raw.name)
    idx[u] = dict(method='GET', url=u, recorded_at=datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        status=status, content_type=ctype, body_file=bf, body_encoding='br', body_sha256=sha, body_bytes=len(data), **extra)

if which == 'usda':
    gz = open(CATALOG, 'rb').read()
    foods = [json.loads(l) for l in gzip.decompress(gz).decode().split('\n')[1:] if l]
    from_catalog = 'prisma/data/usda-foods.jsonl.gz sha256 ' + hashlib.sha256(gz).hexdigest() + '; no call to USDA'

done = 0
stop = False
for r in rows:
    for u in wanted(r):
        if stop or u in idx or done >= budget: continue
        if which == 'usda' and u.startswith(USDA):
            q = urllib.parse.unquote(re.search(r'[?&]query=([^&]*)', u).group(1))
            data = catalog_answer(q, foods); done += 1
            save(u, data, 200, 'application/json', dict(from_catalog=from_catalog))
            print(r['id'], 'catalog', len(data), u, flush=True)
        elif which == 'off' and u.startswith(OFF):
            before = {n['at'] for row in rows for n in row.get('not_saved', []) if n['url'] == u}
            if before and not (len(before) == 1 and before.pop().startswith(ASK_ONCE_MORE)): continue
            done += 1
            with tempfile.TemporaryDirectory() as t:
                p = subprocess.run(['curl', '-s', '-m', '60', '-D', t + '/h', '-o', t + '/b', '-H', 'User-Agent: ' + UA,
                                    '--suppress-connect-headers', '-w', '%{http_connect} %{http_code}', u],
                                   capture_output=True, text=True)
                h = open(t + '/h', encoding='latin-1').read().replace('\r', '') if os.path.exists(t + '/h') else ''
                blocks = [b for b in h.split('\n\n') if b.strip()]
                last = blocks[-1].splitlines() if blocks else ['HTTP/0 0']
                status = int(last[0].split()[1])
                H = {l.split(':', 1)[0].lower(): l.split(':', 1)[1].strip() for l in last[1:] if ':' in l}
                data = open(t + '/b', 'rb').read() if os.path.exists(t + '/b') else b''
            print(r['id'], status, len(data), u, flush=True)
            connect, code = p.stdout.split()
            # Our own proxy said no, or curl found no host or no way to it (exit 5, 6, 7): the source was never asked.
            if code == '000' and (connect not in ('000', '200') or p.returncode in (5, 6, 7)):
                print(f'the call never left our network (proxy {connect}, curl {p.returncode}): stopping'); stop = True
                continue
            facts = food_facts(data) if status == 200 else None
            if facts is not None:
                save(u, facts, 200, H.get('content-type'), dict(request_headers={'User-Agent': UA}))
            else:
                at = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
                for row in rows:  # every row sending this URL keeps the refusal
                    if u in row.get('requests', []):
                        row.setdefault('not_saved', []).append(dict(url=u, status=status, at=at)); break
                if status == 429:
                    print('429: stopping'); stop = True
            time.sleep(gap)

for r in rows:
    r['recorded'] = bool(r.get('requests')) and all(u in idx for u in wanted(r))
json.dump(dict(sorted(idx.items())), open(idx_path, 'w'), indent=2)
open(idx_path, 'a').write('\n')
json.dump(doc, open(BAR + '/rows.json', 'w'), indent=2)
open(BAR + '/rows.json', 'a').write('\n')
# Committed files pass the repository's Prettier check (lefthook pre-commit).
subprocess.run(['npx', 'prettier', '--write', idx_path, BAR + '/rows.json'], cwd=ROOT, check=True, capture_output=True)
print('recorded rows', sum(r['recorded'] for r in rows), 'of', len(rows))
