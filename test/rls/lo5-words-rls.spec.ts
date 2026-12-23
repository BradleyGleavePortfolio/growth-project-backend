// @ts-nocheck
// Review scratch (LO round 5): words nobody chose, held against Postgres. Never merge.
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { wordRoot, KEPT_AS_WRITTEN } from '../../src/food/food-word-root';
jest.setTimeout(900_000);
const kept = (w) => KEPT_AS_WRITTEN.some((k) => (k.ending ? w.endsWith(k.word) : w === k.word));
let seed = 20261223;
const rnd = (n) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
const pick = (a) => a[rnd(a.length)];
const kitchen = 'dredged creamiest parbaked spatchcocked overripe rehydrated julienned zested macerated tempered proofed caramelizing deglazed saltines crumbles ladyfingers snickerdoodles whoopie gyoza pierogies tzatziki chimichurri gochujang kimchi sauerkraut bratwursts liverwurst mortadella soppressata bresaola halloumi labneh ricotta burrata manchego gruyere emmental cheddary ghee drippings schmaltz lard shortening buttermilks clabber skyr kefir muesli granolas porridges grits polenta farro bulgur freekeh teff amaranth sorghum millet tapioca arrowroot xanthan psyllium flaxseeds hempseeds nori kombu dulse spirulina chlorella boba tisanes yerba kombuchas switchel cordials syrupy molasses treacle piloncillo jaggery fondant sprinkles meringues marzipan nougat pralines brittle toffees butterscotches lozenges chewables gummies electrolytes effervescent'.split(' ');
it('words nobody chose', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL); url.search = '';
  const prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const cut = gunzipSync(readFileSync(join(__dirname, '../fixtures/lo5/usda-cut.jsonl.gz'))).toString().split('\n').slice(1).filter(Boolean).map((l) => JSON.parse(l));
  const cutWords = new Set(cut.flatMap((r) => `${r.name} ${r.brand ?? ''} ${r.category ?? ''}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
  const ends = 'ed eed ied ies ing ings s ss us es ly ily ally ily er ers est ful fully fulness ness nesses less lessly able ably ible ibly al ally alism ality alities ance ancy ence ency ent ently ement ements ment ments ism ist ists ize izes ized izing izer ization ational ation ator ative ive ively iveness ivity ous ously ousness ion ions ional tion sion ic ical ically icate iciti ogy ogi ogist ogists bli bly li y ey ay oy ys yed ying ee eedly edly ingly ll lls lle ate ates ated ie ied iest iness ier e es'.split(' ');
  const cons = 'b c d f g h j k l m n p q r s t v w x y z bl br ch cl cr dr fl fr gl gr kn ph pl pr qu sc sh sk sl sm sn sp st sw th tr tw wh wr tt ll ss ff pp nn mm rr zz dd bb gg ck gh ng nt nd'.split(' ');
  const vow = 'a e i o u y ae ai ay ea ee ei eu ey ie oa oe oi oo ou oy ue ui uy io ia'.split(' ');
  const made = new Set();
  const own = [...cutWords].filter((w) => /^[a-z]+$/.test(w));
  for (const w of [...own, ...kitchen]) for (let i = 0; i < 6; i++) { made.add(w + pick(ends)); made.add(w.slice(0, 1 + rnd(w.length)) + pick(ends)); }
  for (let k = 0; k < 4_000_000 && made.size < 700_000; k++) {
    let w = rnd(3) ? pick(cons) : '';
    for (let n = 1 + rnd(3); n > 0; n--) w += pick(vow) + (rnd(5) ? pick(cons) : '');
    if (rnd(4)) w += pick(ends);
    if (rnd(6) === 0) w += pick(ends);
    made.add(w);
  }
  // letters by chance, and letters that no accent rule takes away
  for (let i = 0; i < 150_000; i++) { let w = ''; for (let n = 1 + rnd(9); n > 0; n--) w += 'aeiouybcdfglmnprstvwxzhk'[rnd(24)]; made.add(w); }
  for (let i = 0; i < 20_000; i++) { let w = ''; for (let n = 2 + rnd(9); n > 0; n--) w += 'aeiouyøœßæłđbcdlnrst'[rnd(20)]; made.add(w + (rnd(2) ? pick(ends) : '')); }
  const report = [];
  const held = async (name, words) => {
    const list = [...new Set(words)];
    let differ = 0, compared = 0, dropped = 0, cutUp = 0; const some = [];
    const byRoot = new Map(), byRule = new Map();
    for (let i = 0; i < list.length; i += 20000) {
      const rows = await prisma.$queryRaw`SELECT w, tsvector_to_array(to_tsvector('english', w)) AS r FROM unnest(${list.slice(i, i + 20000)}::text[]) w`;
      for (const { w, r } of rows) {
        if (!r.length) { dropped++; continue; }
        if (r.length > 1) { cutUp++; continue; }
        compared++;
        if (!kept(w) && wordRoot(w) !== r[0]) { differ++; if (some.length < 40) some.push(`${w}: ${wordRoot(w)}, not ${r[0]}`); }
      }
    }
    report.push({ name, words: list.length, compared, dropped, cutUp, differ, some });
  };
  await held('cut of the list', cutWords);
  await held('kitchen words', kitchen);
  await held('made words', made);
  const [v] = await prisma.$queryRaw`SELECT version() AS v`;
  const roots = await prisma.$queryRaw`SELECT w, (tsvector_to_array(to_tsvector('english', w)))[1] AS r FROM unnest(${kitchen}::text[]) w`;
  mkdirSync('/tmp/rls-suites', { recursive: true });
  writeFileSync('/tmp/rls-suites/lo5-words.txt', [v.v, ...report.map((r) => JSON.stringify(r)), roots.map((r) => `${r.w}:${r.r}`).join(' ')].map((l) => 'LO5W ' + l).join('\n') + '\n');
  await prisma.$disconnect();
  expect(report.every((r) => r.compared > 0)).toBe(true);
});
