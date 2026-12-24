// LS lens attack on test/food-score/bar/record.py: made-up rows, a stand-in curl, no call leaves the machine.
import { spawnSync } from 'child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { brotliDecompressSync } from 'zlib';

const OFF = 'https://world.openfoodfacts.org/';
const url = (w: string) => `${OFF}cgi/search.pl?search_terms=${w}&json=1`;
const FIRST = '2026-12-11T01:43:11Z';
type Row = { id: string; requests: string[]; recorded: boolean; not_saved?: { url: string; status: number; at: string }[] };
const row = (id: string, w: string, ...at: string[]): Row => ({
  id, requests: [url(w)], recorded: false,
  ...(at.length ? { not_saved: at.map((t) => ({ url: url(w), status: 503, at: t })) } : {}),
});
let home: string;
let bar: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ls-1366-'));
  bar = join(home, 'test', 'food-score', 'bar');
  mkdirSync(join(bar, 'answers'), { recursive: true });
  mkdirSync(join(home, 'bin'));
  copyFileSync(join(process.cwd(), 'test/food-score/bar/record.py'), join(bar, 'record.py'));
  writeFileSync(
    join(home, 'bin', 'curl'),
    `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -D) head=$2; shift ;; -H|-m|-w) shift ;; -*) ;; *) url=$1 ;; esac; shift; done
echo "$url" >> "$FAKE/called"
connect=200; code=200; end=0
echo '{"count":1,"products":[{"code":"1","product_name":"Bar"}]}' > "$out"
case "$url" in
  *status-*) code=$(sed -E 's/.*status-([0-9]+).*/\\1/' <<<"$url"); echo busy > "$out" ;;
  *hollow*) echo '{"count":41,"page_count":0,"products":[]}' > "$out" ;;
  *json-error*) echo '{"error":"busy"}' > "$out" ;;
  *cut-off*) echo '{"count":1,"products":[{"code":"1"' > "$out"; end=18 ;;
  *bad-certificate*) code=000; end=60 ;;
  *proxy-hangs-up*) connect=000; code=000; end=56 ;;
  *proxy-502*) connect=502; code=000; end=56 ;;
  *times-out*) code=000; end=28 ;;
  *breaks*) printf ''; exit 1 ;;
  *label*) cp "$FAKE/label.json" "$out" ;;
esac
[ $code = 000 ] && rm -f "$out" || printf 'HTTP/2 %s\\r\\ncontent-type: application/json\\r\\n\\r\\n' $code > "$head"
printf '%s %s' $connect $code
exit $end
`,
  );
  writeFileSync(join(home, 'bin', 'npx'), '#!/bin/bash\n');
  for (const f of ['curl', 'npx']) chmodSync(join(home, 'bin', f), 0o755);
  writeFileSync(join(home, 'sitecustomize.py'), 'import time\ntime.sleep = lambda s: None\n');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const called = () => (existsSync(join(home, 'called')) ? readFileSync(join(home, 'called'), 'utf8').trim().split('\n') : []);
function record(rows: Row[] | null, ...args: string[]) {
  if (rows) {
    writeFileSync(join(bar, 'rows.json'), JSON.stringify({ rows }));
    writeFileSync(join(bar, 'answers', 'index.json'), '{}');
  }
  const r = spawnSync('python3', [join(bar, 'record.py'), 'off', ...args], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, FAKE: home, PYTHONPATH: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
  });
  const out = JSON.parse(readFileSync(join(bar, 'rows.json'), 'utf8')).rows as Row[];
  const answers = JSON.parse(readFileSync(join(bar, 'answers', 'index.json'), 'utf8')) as Record<string, { body_file: string }>;
  return { status: r.status, err: r.stderr.split('\n').slice(-2).join(' '), rows: out, answers };
}
const noted = (r: Row) => (r.not_saved ?? []).map((n) => n.status);

it.each(['status-503', 'status-403', 'status-500', 'json-error', 'cut-off', 'times-out'])('L1 %s is noted once, saved never, asked never again', (w) => {
  const a = record([row('x', w)]);
  expect([a.status, a.answers, a.rows[0].recorded, noted(a.rows[0]).length]).toEqual([0, {}, false, 1]);
  record(null);
  expect(called()).toEqual([url(w)]);
});
it('L2 a 429 stops the run and the later row is not asked and not noted', () => {
  const a = record([row('x', 'status-429'), row('y', 'fine')]);
  expect(called()).toEqual([url('status-429')]);
  expect([noted(a.rows[0]), noted(a.rows[1])]).toEqual([[429], []]);
});
it('L3 an address two rows share, refused on 12-11, is asked once more and no more', () => {
  const a = record([row('x', 'status-503', FIRST), row('y', 'status-503', FIRST)]);
  record(null);
  expect(called()).toEqual([url('status-503')]);
  expect(a.rows.map((r) => noted(r).length)).toEqual([2, 2]);
});
it('L4 the limit of new calls holds', () => {
  record([row('x', 'fine'), row('y', 'fine2')], '1');
  expect(called()).toEqual([url('fine')]);
});
it('L5 the text read off a label goes, wherever in the product it stands', () => {
  const products = [{ product_name: 'Bar', customer_service: 'Maker, 1 High Street', customer_service_en: 'x', producer: 'x', producer_fr: 'x', ingredients_text_en: 'x', nested: { ingredients: ['x'], uploader: 'x', weighers_tags: ['x'], weighters_tags: ['x'], last_modified_by: 'x', last_checker: 'x', userid: 'x' } }];
  writeFileSync(join(home, 'label.json'), JSON.stringify({ count: 1, products }));
  const a = record([row('x', 'label')]);
  const saved = JSON.parse(brotliDecompressSync(readFileSync(join(bar, 'answers', a.answers[url('label')].body_file))).toString());
  expect(saved.products).toEqual([{ product_name: 'Bar', nested: {} }]);
});
it('L6 a list of no products beside a count of 41 is no answer', () => {
  expect(Object.keys(record([row('x', 'hollow')]).answers)).toEqual([]);
});
it.each(['bad-certificate', 'proxy-hangs-up', 'proxy-502'])('L7 %s: the source was never asked, so no refusal is noted', (w) => {
  const a = record([row('x', w, FIRST), row('y', 'fine')]);
  expect([noted(a.rows[0]), called()]).toEqual([[503], [url(w)]]);
});
it('L8 a run that breaks keeps what the source answered before, so nothing is asked a third time', () => {
  const a = record([row('x', 'status-503', FIRST), row('y', 'breaks')]);
  process.stdout.write(`LS L8 status ${a.status} ${a.err}\n`);
  record([...a.rows.slice(0, 1)]);
  expect(called().filter((u) => u === url('status-503')).length).toBe(1);
});
