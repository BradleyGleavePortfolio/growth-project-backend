// FOOD-BAR-ANSWERS-BE: the saved answers of the food search bar (test/food-score/bar) are whole and fair to the source.
// Open Food Facts refused 34 addresses on 2026-12-11. The ruling: one more call to each, then it stays refused. So a
// search the bar still leaves out must name an address refused twice, and nothing was asked a third time.
// The second part runs bar/record.py on made-up rows with a stand-in curl, so no call leaves the machine.
import { spawnSync } from 'child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { brotliDecompressSync } from 'zlib';

const BAR = join(__dirname, 'food-score', 'bar');
const OFF = 'https://world.openfoodfacts.org/';
const CLIENT = 'food-search-test/1.0';
/** The fields of an Open Food Facts product that hold the user names of the people who edited its page. */
const PEOPLE =
  /^(creator|uploader|userid|last_(editor|modified_by|checker)|(editors|checkers|correctors|informers|photographers|weight?ers|teams)(_tags)?)$/;
/** A post code behind its state, a phone number or an e-mail address, as a label prints its maker's. */
const ADDRESS =
  /\b[A-Z]{2},? \d{5}(-\d{4})?\b|\b(1[ .-])?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b|[\w.]+@[\w-]+\.\w/i;

interface Refusal {
  url: string;
  status: number;
  at: string;
}
interface Row {
  id: string;
  typed: string;
  requests: string[];
  recorded: boolean;
  without_outside_services?: boolean;
  not_saved?: Refusal[];
}
interface Answer {
  recorded_at: string;
  body_file: string;
  request_headers?: Record<string, string>;
}

const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const bodyOf = (dir: string, a: Answer): unknown =>
  JSON.parse(brotliDecompressSync(readFileSync(join(dir, 'answers', a.body_file))).toString());
/** The distinct times an address was refused: one refused call is noted on every row that sends the address. */
const refusals = (rows: Row[], url: string) => [
  ...new Set(
    rows.flatMap((r) => (r.not_saved ?? []).filter((n) => n.url === url).map((n) => n.at)),
  ),
];
function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(texts) : [];
}
function peopleFields(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(peopleFields);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(PEOPLE.test(k) ? [k] : []),
    ...peopleFields(v),
  ]);
}

describe('the food bar: its saved answers', () => {
  const rows = read<{ rows: Row[] }>(join(BAR, 'rows.json')).rows;
  const answers = read<Record<string, Answer>>(join(BAR, 'answers', 'index.json'));

  it.each(rows.map((r) => [r.id, r.typed, r] as const))(
    '%s "%s" has every answer, or an address that was refused twice',
    (_id, _typed, row) => {
      const open = row.requests.filter(
        (u) =>
          !answers[u] &&
          !(row.without_outside_services && u.startsWith(OFF)) &&
          refusals(rows, u).length < 2,
      );
      expect(open).toEqual([]);
      // The score counts a row by this mark: a lost search marked otherwise would leave the count in silence.
      const saved = row.requests.every(
        (u) => answers[u] || (row.without_outside_services && u.startsWith(OFF)),
      );
      expect(row.recorded).toBe(saved);
    },
  );

  it('asked no address of Open Food Facts a third time', () => {
    const urls = [...new Set(rows.flatMap((r) => r.requests))].filter((u) => u.startsWith(OFF));
    expect(urls.length).toBeGreaterThan(60);
    const calls = (u: string) => refusals(rows, u).length + (answers[u] ? 1 : 0);
    expect(urls.filter((u) => calls(u) > 2)).toEqual([]);
  });

  it('holds no name of a person and no address in the answers saved since 2026-12-22, and none was asked for in the name of one', () => {
    const added = Object.entries(answers).filter(
      ([url, a]) => url.startsWith(OFF) && a.recorded_at >= '2026-12-22',
    );
    expect(added.length).toBeGreaterThan(0);
    for (const [url, a] of added) {
      expect([url, a.request_headers]).toEqual([url, { 'User-Agent': CLIENT }]);
      expect([url, peopleFields(bodyOf(BAR, a))]).toEqual([url, []]);
      expect([url, texts(bodyOf(BAR, a)).filter((t) => ADDRESS.test(t))]).toEqual([url, []]);
    }
  });
});

describe('bar/record.py off', () => {
  const FIRST = '2026-12-11T01:43:11Z';
  const SECOND = '2026-12-21T04:13:47Z';
  const url = (words: string) => `${OFF}cgi/search.pl?search_terms=${words}&json=1`;
  const refused = (words: string, ...at: string[]) =>
    at.map((t) => ({ url: url(words), status: 503, at: t }));
  const row = (id: string, words: string, ...at: string[]): Row => ({
    id,
    typed: id,
    requests: [url(words)],
    recorded: false,
    ...(at.length ? { not_saved: refused(words, ...at) } : {}),
  });
  const product = {
    code: '1',
    product_name: 'Bar',
    brands: 'Maker',
    nutriments: { 'energy-kcal_100g': 300.5, proteins_100g: 20 },
    creator: 'someone',
    last_editor: 'someone',
    editors_tags: ['someone'],
    images: { front: { rev: 3, uploader: 'someone' } },
    ingredients_text: 'Milk. Made for Maker, Springfield, IL 62701, 1 800 555-0100',
    ingredients_text_fr: 'Lait. Maker, Springfield, IL 62701',
    ingredients: [{ id: 'en:milk', text: 'Milk' }],
  };
  let home: string;
  let bar: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'food-bar-record-'));
    bar = join(home, 'test', 'food-score', 'bar');
    mkdirSync(join(bar, 'answers'), { recursive: true });
    mkdirSync(join(home, 'bin'));
    copyFileSync(join(BAR, 'record.py'), join(bar, 'record.py'));
    writeFileSync(join(home, 'answer.json'), JSON.stringify({ count: 1, products: [product] }));
    // The stand-in curl: notes the address and the client name, and answers by the word in the address.
    writeFileSync(
      join(home, 'bin', 'curl'),
      `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift ;; -D) head=$2; shift ;; -H) echo "$2" >> "$FAKE/clients"; shift ;;
    -m|-w) shift ;; -*) ;; *) url=$1 ;;
  esac; shift
done
echo "$url" >> "$FAKE/called"
connect=200; code=200; cp "$FAKE/answer.json" "$out"
case "$url" in
  *refuses*) code=503; echo busy > "$out" ;; *too-many*) code=429; echo busy > "$out" ;;
  *web-page*) echo '<html>busy</html>' > "$out" ;;
  *our-proxy*) connect=403; code=000; end=56 ;; *no-network*) connect=000; code=000; end=6 ;;
esac
[ $code = 000 ] && rm -f "$out" || printf 'HTTP/2 %s\\r\\ncontent-type: application/json\\r\\n\\r\\n' $code > "$head"
printf '%s %s' $connect $code
exit \${end:-0}
`,
    );
    writeFileSync(join(home, 'bin', 'npx'), '#!/bin/bash\n'); // Prettier has nothing to do here
    for (const f of ['curl', 'npx']) chmodSync(join(home, 'bin', f), 0o755);
    // Python reads this file at its start: a wait is noted, not waited.
    writeFileSync(
      join(home, 'sitecustomize.py'),
      "import time, os\ntime.sleep = lambda s: open(os.environ['FAKE'] + '/slept', 'a').write(f'{s}\\n')\n",
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const lines = (file: string) =>
    existsSync(join(home, file)) ? readFileSync(join(home, file), 'utf8').trim().split('\n') : [];
  function record(rows: Row[] | null, saved: Record<string, unknown> = {}) {
    if (rows) {
      writeFileSync(join(bar, 'rows.json'), JSON.stringify({ rows }));
      writeFileSync(join(bar, 'answers', 'index.json'), JSON.stringify(saved));
    }
    const r = spawnSync('python3', [join(bar, 'record.py'), 'off'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        FAKE: home,
        PYTHONPATH: home,
        PATH: `${join(home, 'bin')}:${process.env.PATH}`,
      },
    });
    expect([r.status, r.stderr]).toEqual([0, '']);
    return {
      rows: read<{ rows: Row[] }>(join(bar, 'rows.json')).rows,
      answers: read<Record<string, Answer>>(join(bar, 'answers', 'index.json')),
    };
  }

  it('asks an address of 2026-12-11 once more, never a third time, 4 s apart, under a plain client name', () => {
    const rows = [
      row('answers now', 'answers', FIRST),
      row('refused again', 'refuses-again', FIRST),
      row('refused twice', 'refused-twice', FIRST, SECOND),
      row('saved', 'saved'),
      row('new', 'refuses-new'),
      row('new, a second row', 'refuses-new'),
      row('no answer inside', 'web-page', FIRST),
    ];
    const first = record(rows, { [url('saved')]: { url: url('saved') } });
    const asked = ['answers', 'refuses-again', 'refuses-new', 'web-page'].map(url);
    expect(lines('called')).toEqual(asked);
    expect(new Set(lines('clients'))).toEqual(new Set([`User-Agent: ${CLIENT}`]));
    expect(lines('slept').map(Number)).toEqual([4, 4, 4, 4]);
    expect(Object.keys(first.answers).sort()).toEqual([url('answers'), url('saved')]);
    expect(first.rows.filter((r) => r.recorded).map((r) => r.id)).toEqual(['answers now', 'saved']);
    expect(refusals(first.rows, url('refuses-again'))).toHaveLength(2);
    expect(refusals(first.rows, url('web-page'))).toHaveLength(2);
    expect(first.rows.filter((r) => refusals([r], url('refuses-new')).length === 1)).toHaveLength(
      2,
    );
    // Run again: nothing is left to ask.
    record(null);
    expect(lines('called')).toEqual(asked);
  });

  it('saves the food facts of an answer and leaves out who edited the page and the text read off the label', () => {
    const { answers } = record([row('answers now', 'answers')]);
    const body = bodyOf(bar, answers[url('answers')]) as { products: unknown[] };
    const { code, product_name, brands, nutriments } = product;
    const facts = { code, product_name, brands, nutriments, images: { front: { rev: 3 } } };
    expect(body).toEqual({ count: 1, products: [facts] });
  });

  it('stops at a 429', () => {
    record([row('too many', 'too-many'), row('after', 'answers')]);
    expect(lines('called')).toEqual([url('too-many')]);
  });

  it.each(['our-proxy', 'no-network'])(
    'stops when the call never left our own network (%s), and does not count it as the source refusing',
    (words) => {
      const { rows } = record([row('blocked', words, FIRST), row('after', 'answers')]);
      expect(lines('called')).toEqual([url(words)]);
      expect(rows[0].not_saved).toEqual(refused(words, FIRST));
    },
  );
});
