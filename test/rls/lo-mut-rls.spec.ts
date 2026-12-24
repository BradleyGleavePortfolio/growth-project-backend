// Review probe (LO lens): breaks of the saved answers and of the recorder, each alone, against the pull request's own spec.
import { spawnSync } from 'child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { brotliCompressSync, brotliDecompressSync } from 'zlib';

const TEST = join(__dirname, '..');
const OUT = join(TEST, 'lo-mut');
type Any = any;
const load = (f: string): Any => JSON.parse(readFileSync(f, 'utf8'));
const OFF = 'https://world.openfoodfacts.org/';

function rowsJson(dir: string, change: (rows: Any[]) => void) {
  const f = join(dir, 'food-score/bar/rows.json');
  const d = load(f);
  change(d.rows);
  writeFileSync(f, JSON.stringify(d));
}
function indexJson(dir: string, change: (idx: Any, urlOf: (typed: string) => string) => void) {
  const f = join(dir, 'food-score/bar/answers/index.json');
  const d = load(f);
  change(
    d,
    (typed) => `${OFF}cgi/search.pl?search_terms=${encodeURIComponent(typed)}&search_simple=1&action=process&json=1&page_size=20`,
  );
  writeFileSync(f, JSON.stringify(d));
}
function body(dir: string, typed: string, change: (b: Any) => void) {
  indexJson(dir, (idx, urlOf) => {
    const f = join(dir, 'food-score/bar/answers', idx[urlOf(typed)].body_file);
    const b = JSON.parse(brotliDecompressSync(readFileSync(f)).toString());
    change(b);
    writeFileSync(f, brotliCompressSync(Buffer.from(JSON.stringify(b))));
  });
}
function edit(dir: string, file: string, from: string, to: string) {
  const f = join(dir, file);
  const s = readFileSync(f, 'utf8');
  if (s.split(from).length !== 2) throw new Error(`not once in ${file}: ${from}`);
  writeFileSync(f, s.replace(from, () => to));
}
const py = (from: string, to: string) => (dir: string) => edit(dir, 'food-score/bar/record.py', from, to);
const byId = (rows: Any[], id: string) => rows.find((r) => r.id === id);

const CASES: [string, (dir: string) => void][] = [
  ['base, nothing changed', () => undefined],
  ['D1 the second refusal of b05 gone', (d) => rowsJson(d, (r) => byId(r, 'b05').not_saved.pop())],
  ['D2 a third refusal of c14', (d) => rowsJson(d, (r) => byId(r, 'c14').not_saved.push({ ...byId(r, 'c14').not_saved[0], at: '2026-12-22T21:00:00Z' }))],
  ['D3 the answer of b03 gone', (d) => indexJson(d, (i, u) => delete i[u('core power chocolate')])],
  ['D4 last_editor in the hummus answer', (d) => body(d, '365 hummus', (b) => (b.products[0].last_editor = 'someone'))],
  ['D5 a phone number in the hummus answer', (d) => body(d, '365 hummus', (b) => (b.products[1].generic_name = 'Call 1-800-555-0100'))],
  ['D6 the project as client of one answer', (d) => indexJson(d, (i, u) => (i[u('big mac')].request_headers['User-Agent'] = 'TheGrowthProject/1.0'))],
  ['D7 one refusal of b05 noted twice', (d) => rowsJson(d, (r) => (byId(r, 'b05').not_saved[1] = { ...byId(r, 'b05').not_saved[0] }))],
  ['D8 the lost rows b03 b08 c19 marked not recorded', (d) => rowsJson(d, (r) => ['b03', 'b08', 'c19'].forEach((i) => (byId(r, i).recorded = false)))],
  ['D9 the refused b05 marked recorded', (d) => rowsJson(d, (r) => (byId(r, 'b05').recorded = true))],
  ['D10 uploader deep in the big mac answer', (d) => body(d, 'big mac', (b) => (b.products[2].images = { front: { uploader: 'someone' } }))],
  ['D11 a street and a town in the hummus answer', (d) => body(d, '365 hummus', (b) => (b.products[1].generic_name = 'Maker, 12 Mill Road, Springfield'))],
  ['R1 uploader stays', py('(creator|uploader|userid|', '(creator|userid|')],
  ['R2 producer and customer_service stay', py("(ingredients|customer_service|producer)", '(ingredients)')],
  ['R3 a refusal noted on the first row only', py("row.setdefault('not_saved', []).append(dict(url=u, status=status, at=at))", "row.setdefault('not_saved', []).append(dict(url=u, status=status, at=at)); break")],
  ['R4 the limit of calls ignored', py('if stop or u in idx or done >= budget: continue', 'if stop or u in idx: continue')],
  ['R5 the answer saved as it came', py("save(u, facts, 200, H.get('content-type')", "save(u, data, 200, H.get('content-type')")],
  ['R6 the row without outside services is asked', py("[u for u in r.get('requests', []) if not (r.get('without_outside_services') and u.startswith(OFF))]", "r.get('requests', [])")],
  ['R7 any 200 with an object is an answer', py(" or not isinstance(answer.get('products'), list)", '')],
  ['R8 the status is not looked at', py('facts = food_facts(data) if status == 200 else None', 'facts = food_facts(data)')],
  ['R9 a row is recorded with one answer of several', py("all(u in idx for u in wanted(r))", 'any(u in idx for u in wanted(r))')],
  ['R10 the wait option may go under 4 s', py('max(4.0, float(sys.argv[3]))', 'float(sys.argv[3])')],
  ['R11 a saved address is asked again', py('if stop or u in idx or done', 'if stop or done')],
  ['R12 asked once more whatever the day of the refusal', py('before.pop().startswith(ASK_ONCE_MORE)', 'before.pop()')],
];

const OWN = `
  const say = (name: string, got: unknown) => process.stdout.write('\\nOWN ' + name + ': ' + JSON.stringify(got) + '\\n');
  const what = (name: string, out: { rows: Row[]; answers: Record<string, Answer> }) =>
    say(name, { called: lines('called').map((u) => u.split('terms=')[1]), rows: out.rows.map((r) => [r.id, r.recorded, (r.not_saved ?? []).map((n) => [n.status, n.at.slice(0, 10)])]), saved: Object.keys(out.answers).map((u) => u.split('terms=')[1]) });
  it.each(['refuses', 'too-many', 'web-page', 'json-busy', 'cut-short', 'timed-out', 'says-403', 'our-proxy', 'no-network'])('own row %s', (w) => {
    what(w, record([row('a', w, FIRST), row('b', 'answers')]));
    what(w + ' second run', record(null));
  });
  it('own row with two addresses, one refused', () => {
    const two = { ...row('two', 'answers'), requests: [url('answers'), url('refuses')] };
    what('two addresses', record([two, row('other', 'refuses')]));
  });
  it('own row without outside services', () => {
    what('without outside services', record([{ ...row('w', 'answers'), without_outside_services: true }]));
  });
  it('own answer with every kind of person and label field', () => {
    writeFileSync(join(home, 'answer.json'), JSON.stringify({ count: 1, products: [{ code: '1', product_name: 'Bar',
      creator: 'X', last_editor: 'X', last_modified_by: 'X', last_checker: 'X', checkers: ['X'], checkers_tags: ['X'], editors: ['X'], correctors_tags: ['X'], informers_tags: ['X'],
      photographers_tags: ['X'], weighers_tags: ['X'], teams: 'X', teams_tags: ['X'], userid: 'X', owner: 'X', owners_tags: 'X', owner_fields: { a: 'X' }, last_editor_id: 'X',
      ingredients_text_en: 'L', customer_service_en: 'L', producer_en: 'L', producer_product_id: 'L', customer_service: 'L', conservation_conditions: 'L', preparation: 'L', warning: 'L', other_information: 'L', origins: 'L' }] }));
    const out = record([row('a', 'answers')]);
    say('fields kept', bodyOf(bar, out.answers[url('answers')]));
  });
});
`;

it('breaks the answers and the recorder, each alone', () => {
  rmSync(OUT, { recursive: true, force: true });
  const names = [...CASES.map(([n]) => n), 'own rows'];
  names.forEach((name, i) => {
    const dir = join(OUT, `m${String(i).padStart(2, '0')}`);
    mkdirSync(dir, { recursive: true });
    cpSync(join(TEST, 'food-bar-answers.spec.ts'), join(dir, 'food-bar-answers.spec.ts'));
    cpSync(join(TEST, 'food-score/bar'), join(dir, 'food-score/bar'), { recursive: true });
    if (name !== 'own rows') return CASES[i][1](dir);
    const f = join(dir, 'food-bar-answers.spec.ts');
    let s = readFileSync(f, 'utf8');
    s = s.slice(0, s.lastIndexOf('});')) + OWN;
    s = s.replace('  *web-page*)', () => `  *json-busy*) echo '{"status":"busy"}' > "$out" ;; *cut-short*) echo '{"products":[{"code":' > "$out" ;;
  *timed-out*) connect=200; code=000; end=28 ;; *says-403*) code=403; cp "$FAKE/answer.json" "$out" ;;
  *web-page*)`);
    writeFileSync(f, s);
  });
  const report = join(OUT, 'report.json');
  const run = spawnSync('npx', ['jest', '--config', 'jest.config.js', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${report}`, 'test/lo-mut/'], { cwd: join(TEST, '..'), encoding: 'utf8', maxBuffer: 1 << 28 });
  const r = load(report);
  const lines = r.testResults
    .map((t: Any) => {
      const i = Number(/lo-mut\/m(\d+)/.exec(t.name)?.[1]);
      const red = t.assertionResults.filter((a: Any) => a.status === 'failed');
      return [i, `MUTATION ${names[i]} -> ${red.length ? 'RED' : 'GREEN'} ${t.assertionResults.length - red.length}/${t.assertionResults.length} ${red.map((a: Any) => a.title.slice(0, 90)).join(' || ')} ${t.assertionResults.length ? '' : t.message.slice(0, 400)}`];
    })
    .sort((a: Any, b: Any) => a[0] - b[0])
    .map((x: Any) => x[1]);
  process.stdout.write(`\n${lines.join('\n')}\n${`${run.stdout}\n${run.stderr}`.split('\n').filter((l) => l.startsWith('OWN ')).join('\n')}\n`);
  rmSync(OUT, { recursive: true, force: true });
  expect(r.testResults).toHaveLength(names.length);
}, 900_000);
