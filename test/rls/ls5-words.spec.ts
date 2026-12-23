import { readFileSync, writeSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { SMALL_WORDS } from '../../src/food/food.service';
import { foldWord } from '../../src/food/food-spelling';
import { KEPT_AS_WRITTEN, wordRoot } from '../../src/food/food-word-root';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const say = (s: string) => writeSync(1, `LS5|${s}\n`);
const ROOT = join(__dirname, '..', '..');
const file = (p: string) => readFileSync(join(ROOT, p));
const json = (p: string) => JSON.parse(file(p).toString());
const list = (p: string): { name: string; brand?: string | null }[] =>
  gunzipSync(file(p)).toString().split('\n').slice(1).filter(Boolean).map((l) => JSON.parse(l));
const read = (t: string) =>
  t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const kept = (w: string) => KEPT_AS_WRITTEN.some((k) => (k.ending ? w.endsWith(k.word) : w === k.word));
const old = (f: string) =>
  foldWord(f)
    .replace(/^(.*[aeiouy].*?)([bdfgmnprt]?)\2((?<!i)ed|ing)$/, '$1$2')
    .replace(/(ie|y)$/, 'i')
    .replace(/e$/, '');

const ENDINGS = (
  's es ed ing er ers est ly ness ful less able ible ment ments ion ions ation ations ational ationally ization izations izer izers ' +
  'ize izes ized izing ise ised ate ates ated ator ators ative atively ive ives ively iveness ivity ous ously ousness al ally alism ' +
  'alist ality alities ical ically icate icates icity icities ic ics ism isms ist ists ogist ogists ogy ogies ogi ence ences ency ' +
  'encies ance ances ancy ancies ant ants ent ents ently antly y ys ies ied ier iest ying yed yer ee ees eed eeds eedly edly ingly ' +
  'inged fulness fulnesses fully lessly lessness ability abilities abli ibly ably biliti bility tional tionally ition eous ious uous ' +
  'ss sses sse us uses ism e ey eys oy ay ays oes os ii ll lle el elly lic th thy ght wed xed xing xes wing yy ity eer ish ishly ' +
  'ette etta oid ward wards wise like some hood ship dom let lets ling lings kin y1 2 s1 0s'
).split(' ');

const CHOSEN = (
  'skis skies sky skying dying lying tying dyed died dies die dye lied lies lie tied ties tie vied vies pied pies pie hied dry dries ' +
  'dried drier driest dryer dryers dryly drying drily fry fries fried frier fryer fryers frying refried refry stirfried panfried airfried ' +
  'unfried deepfried idly gently ugly uglier early earlier only singly news howe atlas cosmos bias andes atlases newsy skied ' +
  'inning innings outing outings canning cannings herring herrings earring earrings proceed proceeds proceeded proceeding exceed exceeds ' +
  'exceeding succeed succeeds succeeding feed feeds seed seeds seeded seeding weed bleed agreed agreedly freed freedom reed deed indeed ' +
  'inbreed creed screed speed speeds speeded heed need needed needy greed greedy greedily aniseed linseed flaxseed hempseed poppyseed ' +
  'y ya yo yy yyy yes yet yam yams yogurt yogurts yoghurt yoghurts yolk yolks yellow yeast yeasty yerba yuzu yucca yakult yoplait ' +
  'say says saying sayed boy boys toy toys key keys monkey monkeys whey wheys soy soya soybean soybeans bay bays bayed payed played ' +
  'enjoy enjoys enjoyed enjoying enjoyment eye eyes eyed dye gyro gyros pyrex myrtle rhythm rhythms syrup syrups lychee lychees ' +
  'gas gases gass bus buses buss kiss kisses kissed miss misses mississippi mass masses massed massing less lesser lessen pass passes ' +
  'grass grasses grassy bass basses glass glasses glassed cheeses cheese cheesy cheesier hummus hummuses octopus asparagus citrus ' +
  'couscous cactus cactuses focus focused focuses focusing focussed versus campus lotus walrus us bus plus plusses plusing this thus ' +
  'apologist psychologist psychology psychologies technologies technologist biologist ecologist mixologist mixology mixologies ' +
  'national nationally rational rationally relational sensational conditional conditionally traditional traditionally additional ' +
  'nutritional nutritionally functional functionality internationals international generational operational educational ' +
  'generic generics general generally generous generously generation generate communism communion communicate community communities ' +
  'arsenic arsenal arsenide commune communal communed generalize generality hop hops hoped hopped hoping hopping hopper hoppy hope ' +
  'hopeful hopefully hopefulness bed beds bedding shed shedding egg eggs egged egging eggy eggless add adds added adding additive ' +
  'additives odd oddly ebb ebbed inn inns err erred erring all ill well bell bells ball balls balling fill filled filling fillings ' +
  'roll rolls rolled rolling controll controlled controlling controller fizz fizzed fizzing buzz buzzed jazz cuff cuffed stuff ' +
  'stuffed stuffing stuffings puff puffed puffs mix mixed mixing mixes mixer box boxed boxes boxing tax taxed wax waxed waxy saw ' +
  'sawed chew chewed chewy chewing show showed stew stewed stewing raw rawer ice iced ices icing icings icee icees ate eat eats ' +
  'eaten eating eater oat oats oaten oatly oatmeal ale ales ape apes ace aces ade ades age ages aged aging able ably ably use used ' +
  'uses using user useful usefully uselessness one ones once only bee bees been beer beers beeed abed abet able act acts acted ion ' +
  'ions lion lions onion onions million billion fashion fashioned region regional cushion adhesion champion station stations ' +
  'suggestion question questions digestion session ration rations potion option options eel eels eeled feel feeling agree agrees ' +
  'agreeable flee fleece free frees freely freeze freezes frozen see sees seen tree trees knee kneel coffee coffees toffee toffees ' +
  'decaffeinated caffeinated caffeine sugar sugars sugared sugary sweeten sweetened sweetener sweeteners unsweetened salted unsalted ' +
  'conditionnel table tables tabled tabling troubled troubling size sized sizes sizing sizable baked bakery bakeries baker bakes ' +
  'baking cake cakes caked bake grate grated grating plate plated creation creative creatively creativity relate related relative ' +
  'native alternative alternatively natives sative demonstrative figurative formative normative vegetative preservative preservatives ' +
  'electricity electrical electriciti electrolyte electrolytes formaliti formality formalities sensibiliti sensibility feudalism ' +
  'decisiveness hopefulness callousness formalize electricical goodness kindness happiness business businesses witness wellness ' +
  'freshness fresher freshest freshly revival allowance inference airliner adjustable defensible irritant replacement adjustment ' +
  'dependent adoption homologou communism activate angulariti homologous effective bowdlerize probate rate cease controll roll ' +
  'principe principle principles principal divine divines airly fairly fairy fairies dairy dairies daily dailies grape grapes ' +
  'grapefruit berry berries berri cherry cherries curry curries candy candies candied caramel caramels caramelized caramelised ' +
  'chocolate chocolates chocolatey chocolaty chocolat vanilla vanillas almond almonds nut nuts nutty nuttier walnut walnuts pea peas ' +
  'peanut peanuts peach peaches pear pears bean beans beany lentil lentils rice rices riced ricing noodle noodles pasta pastas ' +
  'biscuit biscuits cookie cookies cookied brownie brownies smoothie smoothies calorie calories caloried calory pastrie pastries ' +
  'pastry tortilla tortillas tortillias quesadilla burrito burritos taco tacos nacho nachos potato potatoes tomato tomatoes mango ' +
  'mangoes mangos avocado avocados loaf loaves half halves leaf leaves knife knives calf calves goose geese mouse mice ' +
  'mm mms ms oz ozs lb lbs ml mg kg tsp tbsp ct pk pks doz pkg pkgs co llc inc corp ltd usa bbq blt pb pbj xl xxl nfs aaa ' +
  'bbbb eeee eieio aeiou aeiouy ying ing ed eed eedly ly li s ss sss es ies ied e ee y ye ey ay oy uy yay yoyo oyoy ' +
  '7up 7ups 5hour 1lb 12oz 2x 3s 100s 1e5 3e5 1e 0x10 90s 90ies 80ies 12ounces omega3 omega3s b12 b12s vitamin d3 co2 h2o k2 ' +
  '3x3x3 1st 2nd 3rd 4th 10th 1970s x100s n95 r2d2 4ed 4ing s4s 2in1 5alive v8 v8s 50s50 1080p ' +
  'x xx xxx kwx wxy ayed oyed uyed eying oying lyed byed flyed flying flies flied fly flyer cry cries cried crying try tries tried ' +
  'spy spied sly slyly shy shyly dryness whey wheyey graying grayed greying clayed clay clays'
).split(' ');
const OTHER = [
  'crème', 'jalapeño', 'jalapeños', 'smørrebrød', 'køtbullar', 'straße', 'weißwurst', 'œuf', 'æble', 'łosoś', 'ħobż', 'đậu', 'ıspanak',
  'щи', 'борщи', 'сыры', 'творогed', 'кефирing', 'τυρί', 'τυριάs', 'ψωμίed', '寿司', '豆腐', 'ラーメン', '김치', 'لبن', 'חלב', 'ข้าว', 'नान', 'naïvely',
  '½cup', '1½', 'x²', 'm²s', '①', 'ⅷ', 'ªs', 'ºs', 'ﬁsh', 'ﬂies', 'İstanbul', 'ſalt', 'Kelvins', 'ǆed', '𝒂𝒃ed', '𐐀𐐁s', 'ÿes', 'ñs', 'ñies', 'øed', 'øing',
  'bøing', 'æs', 'ßs', 'øies', 'aøs', 'æed', 'tæed', 'bæing', 'œing', 'bœufs', 'zzzæs', 'sœurs', 'œuvres',
];

/** A seeded picker, so the made words are the same each time. */
let seed = 1343;
const rnd = (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return seed % n;
};

(liveTestDatabaseUrl() ? describe : describe.skip)('LS5 words', () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    prisma = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl() } } });
  });
  afterAll(() => prisma.$disconnect());

  const names = [
    ...json('prisma/data/seed-foods.json'),
    ...list('prisma/data/usda-foods.jsonl.gz'),
    ...list('test/fixtures/brand-foods-search/list-rows.jsonl.gz'),
    ...list('test/fixtures/ls5/usda-cut.jsonl.gz'),
  ].map((r) => `${r.name} ${r.brand ?? ''}`);
  const typed = [
    ...json('test/food-score/foods.json').rows.map((r: { typed: string }) => r.typed),
    ...json('test/food-score/bar/rows.json').rows.map((r: { typed: string }) => r.typed),
    ...json('test/fixtures/brand-foods-search/typed-searches.json'),
  ];
  const vocab = new Set([...names, ...typed].flatMap((t) => read(t)));

  async function compare(what: string, words: Iterable<string>, show = 60) {
    const all = [...new Set(words)];
    let differs = 0;
    let dropped = 0;
    let more = 0;
    const out: string[] = [];
    for (let i = 0; i < all.length; i += 50_000) {
      const part = all.slice(i, i + 50_000);
      const rows = await prisma.$queryRaw<{ w: string; roots: string[] }[]>`
        SELECT w, tsvector_to_array(to_tsvector('english', w)) AS roots FROM unnest(${part}::text[]) w`;
      if (rows.length !== part.length) say(`${what}: ${part.length} asked, ${rows.length} answered`);
      for (const { w, roots } of rows) {
        if (!roots.length) {
          dropped += 1;
          if (!SMALL_WORDS.has(w)) out.push(`dropped, not a small word: ${w}`);
          continue;
        }
        if (roots.length > 1) more += 1;
        if (kept(w)) continue;
        if (roots[0] !== wordRoot(w) || roots.length > 1) {
          differs += 1;
          out.push(`${w}: rule ${wordRoot(w)}, Postgres ${roots.join('+')}`);
        }
      }
    }
    say(`${what}: ${all.length} words, dropped ${dropped}, more than one root ${more}, differ ${differs}`);
    for (const l of out.slice(0, show)) say(`   ${l}`);
    return differs;
  }

  it('made words', async () => {
    const v = await prisma.$queryRaw<{ v: string }[]>`SELECT version() v`;
    say(v[0].v);
    say(`vocabulary ${vocab.size}`);
    await compare('chosen', CHOSEN, 200);
    await compare('other alphabets', OTHER.map((w) => w.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()), 100);
    await compare('vocabulary', vocab);
    await compare('every start of a word', [...vocab].flatMap((w) => [...w].map((_, i) => w.slice(0, i + 1))));
    const plain = [...vocab].filter((w) => /^[a-z]+$/.test(w));
    await compare('vocabulary with endings', plain.flatMap((w) => ENDINGS.map((e) => w + e)));
    await compare('vocabulary less one letter, with endings', plain.filter((w) => w.length > 3).flatMap((w) => ENDINGS.map((e) => w.slice(0, -1) + e)));
    await compare('vocabulary, last letter doubled', plain.flatMap((w) => ['ed', 'ing', 'er', 'y', 's', 'edly', 'ingly'].map((e) => w + w.slice(-1) + e)));
    const letters = 'aaeeiioouuyybcdfghjklmnpqrstvwxz';
    const made: string[] = [];
    for (let i = 0; i < 500_000; i += 1) {
      let w = '';
      const n = 1 + rnd(5);
      for (let k = 0; k < n; k += 1) w += letters[rnd(letters.length)];
      const e = rnd(4);
      for (let k = 0; k < e; k += 1) w += ENDINGS[rnd(ENDINGS.length)].replace(/\d/g, '');
      made.push(w);
    }
    await compare('made at random', made);
    const three: string[] = [];
    const abc = 'abcdefghijklmnopqrstuvwxyz';
    for (const a of abc) for (const b of abc) { three.push(a + b); for (const c of abc) three.push(a + b + c); }
    await compare('all words of two and three letters', three);
    const four: string[] = [];
    for (const a of abc) for (const b of abc) for (const e of ['ed', 'es', 'ly', 'ed', 'ing', 'ies', 'ied', 'ion', 'eed', 'ate', 'ess', 'yed', 'ying', 'ell', 'ee', 'ye', 'ey']) four.push(a + b + e);
    await compare('two letters and an ending', four);
    await compare('digits inside', plain.slice(0, 4000).flatMap((w) => [`${w}3`, `3${w}`, `${w.slice(0, 1)}7${w.slice(1)}`, `${w}3s`, `2${w}s`]));
    const long = ['a', 'b', 'ab', 'ing', 'ed', 'ly', 'ational', 'y', 'ss', 'eed', 'ie', 'ies'].map((s) => s.repeat(200).slice(0, 200));
    await compare('200 letters', [...long, ...long.map((l) => `${l}s`), ...long.map((l) => `b${l}ing`)]);
    say(`empty text: "${wordRoot('')}"`);
  }, 600_000);

  it('joined pairs', async () => {
    const rows = names.map((n) => read(n));
    const pairs = new Map<string, [number, string]>();
    rows.forEach((r, n) => r.forEach((w, i) => {
      if (!r[i + 1]) return;
      const key = `${w} ${r[i + 1]}`;
      const had = pairs.get(key);
      pairs.set(key, [(had?.[0] ?? 0) + 1, had?.[1] ?? names[n]]);
    }));
    await compare('joined pairs', [...pairs.keys()].map((p) => p.replace(' ', '')), 60);
    const byRoot = new Map<string, string[]>();
    const byOld = new Map<string, string[]>();
    for (const w of vocab) {
      byRoot.set(wordRoot(w), [...(byRoot.get(wordRoot(w)) ?? []), w]);
      byOld.set(old(w), [...(byOld.get(old(w)) ?? []), w]);
    }
    const hits = [...pairs].flatMap(([p, [n, name]]) => {
      const j = p.replace(' ', '');
      const known = (byRoot.get(wordRoot(j)) ?? []).filter((w) => w !== j);
      if (!known.length || vocab.has(j)) return [];
      const before = (byOld.get(old(j)) ?? []).filter((w) => w !== j);
      return [`${p} (${n}) = ${known.join(' ')}${before.length ? ' [before too]' : ' [new]'} in: ${name.slice(0, 90)}`];
    });
    say(`pairs of neighbours ${pairs.size}; read as another known word: ${hits.length}`);
    hits.slice(0, 200).forEach((h) => say(`   ${h}`));
  }, 600_000);

  it('time', () => {
    const words = [...vocab];
    const ms = (f: () => void) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };
    for (let k = 0; k < 3; k += 1)
      say(`all ${words.length} words: now ${ms(() => words.forEach((w) => wordRoot(w))).toFixed(1)} ms, before ${ms(() => words.forEach((w) => old(w))).toFixed(1)} ms`);
    for (const s of ['a', 'b', 'ab', 'as', 'ing', 'ied', 'y', 'nn', 'sa', 'aas'])
      for (const n of [200, 2000, 15000]) {
        const w = s.repeat(n).slice(0, n);
        say(`"${s}" x ${n}: now ${ms(() => wordRoot(w)).toFixed(2)} ms, before ${ms(() => old(w)).toFixed(2)} ms; with x at the end: now ${ms(() => wordRoot(`${w}x`)).toFixed(2)}, before ${ms(() => old(`${w}x`)).toFixed(2)}; with ts at the end: now ${ms(() => wordRoot(`${w}ts`)).toFixed(2)}, before ${ms(() => old(`${w}ts`)).toFixed(2)}`);
      }
  }, 600_000);
});
