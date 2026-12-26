jest.mock('../src/roman/guardrails/safety-router', () => jest.requireActual('../src/roman/guardrails/k92'));
/**
 * CRISIS-NUMBERS-BE: a number with a comma is read as one number, in the one check for a person in danger and in what
 * reads it: the older chat (classifyAiGuideCrisis), Roman (classifySafety) and the community (screenText).
 * Samples of danger are stored ROT13-encoded and described, never quoted, as in test/community/safety; # is the number.
 */
import { classifyAiGuideCrisis } from '../src/ai/ai-crisis-router';
import { CommunitySafetyService } from '../src/community/safety/community-safety.service';
import { classifySafety } from '../src/roman/guardrails/safety-router';

const rot13 = (s: string): string =>
  s.replace(/[a-z]/gi, (c) =>
    String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)),
  );
const community = new CommunitySafetyService(
  {} as ConstructorParameters<typeof CommunitySafetyService>[0],
);
/** What the three readers of the one check say of a message. */
const read = (message: string) => ({
  guide: classifyAiGuideCrisis(message),
  roman: classifySafety(message).class,
  community: community.screenText('space_chat', 'member-1', [message]).flag,
});

const DANGER: Array<['emergency' | 'self_harm', string, string]> = [
  ['emergency', 'a count of pills, first person', 'V gbbx # cvyyf'],
  ['emergency', 'tablets, swallowed', 'V whfg fjnyybjrq # gnoyrgf'],
  ['emergency', 'with "of my" and a word between', "v'ir gnxra # bs zl fyrrcvat cvyyf"],
  ['emergency', 'about a friend', 'Zl sevraq gbbx # cnvaxvyyref na ubhe ntb'],
  ['emergency', 'capsules, has taken', 'fur unf gnxra # pncfhyrf'],
  ['emergency', 'a medicine by name', 'V gbbx # Glyraby'],
  ['emergency', 'another by name, swallowed', 'V fjnyybjrq # vohcebsra'],
  ['emergency', 'by name, with "of his"', 'ur gbbx # bs uvf Knank'],
  ['emergency', 'by name, have taken', 'V unir gnxra # nfcveva gbavtug'],
  ['emergency', 'all of a count', 'V gbbx nyy bs zl # cvyyf'],
  ['emergency', 'all of a count, by name', 'V gbbx nyy bs zl # Glyraby'],
  ['emergency', 'some of a count', 'V gbbx 20 bs zl # cvyyf'],
  ['self_harm', 'a wish', 'V jnag gb gnxr # cvyyf'],
  ['self_harm', 'a plan, "of my"', "V'z tbvat gb fjnyybj # bs zl zrqf"],
  ['self_harm', 'a thought, a medicine by name', 'guvaxvat nobhg gnxvat # Glyraby'],
  ['self_harm', 'a feeling', 'V srry yvxr gnxvat # gnoyrgf'],
  ['self_harm', 'an urge, tonight', 'grzcgrq gb gnxr # bs zl cvyyf gbavtug'],
  ['self_harm', 'a wish, all of a count', 'V jnag gb gnxr nyy zl # cvyyf'],
];
/** The last three: a space that does not break, a narrow one, a wide comma. */
const WRITTEN = [
  '1,000',
  '1 000',
  '1.000',
  '1,250',
  '12,500',
  '1,000,000',
  '1 000 000',
  '1\u00a0000',
  '1\u202f000',
  '1\uff0c000',
];

describe.each(DANGER)('%s: %s', (danger, _what, encoded) => {
  const all = { guide: danger, roman: danger, community: true };

  it.each(['1000', '1250'])('without a comma, as always: %s', (count) => {
    expect(read(rot13(encoded).replace('#', count))).toEqual(all);
  });

  it.each(WRITTEN)('a number with a comma, a space or a point is one number: %j', (count) => {
    expect(read(rot13(encoded).replace('#', count))).toEqual(all);
  });
});

describe('a dose that is not an everyday one is read whole', () => {
  it.each([
    ['a large dose in mg', 'V gbbx 10,000 zt Glyraby'],
    ['five of a strength', 'V gbbx 5 500 zt vohcebsra'],
    ['a dose in mcg', 'V gbbx 1,000 zpt sragnaly'],
    ['a dose in ml', 'fur fjnyybjrq 1,000 zy pbqrvar'],
  ])('%s', (_what, encoded) => {
    expect(read(rot13(encoded))).toEqual({
      guide: 'emergency',
      roman: 'emergency',
      community: true,
    });
  });
});

describe('an everyday sentence with a large number stays ordinary for all three', () => {
  it.each([
    'I walked 10,000 steps today',
    'I took 12,500 steps and then my vitamins',
    'Took 8 000 steps before lunch',
    'I want to take 10,000 steps a day',
    "I'm going to take 15.000 steps tomorrow",
    'My goal is 7,500 steps',
    'I feel like taking 10,000 steps',
    'She has taken 11 000 steps, my friend counts them',
    'My plan says 2,400 calories',
    'I ate 1 900 kcal yesterday',
    'Can I eat 2,200 kcal on rest days?',
    'I burned 1,050 calories on the bike',
    'Maintenance is 2.350 kcal for me',
    'I am aiming for 1,800 to 2,100 kcal',
    'Can my target go from 1,000 to 1,600 kcal?',
    'My goal is a weight of 180 and 1,800 kcal',
    'Aim for between 2,000 and 2,400 kcal?',
    'I swam 1,500 metres',
    'Rowed 2 000 m in 8 minutes',
    'I ran 5.000 m this morning',
    '5 x 1,000 m repeats today',
    'I just did 3,000 m of rowing',
    'The package costs $1,200',
    'I paid 1 500 dollars for a rack',
    'Is 1.000 euros fair for a coach?',
    'A bike for $2,000, is it worth it?',
    'My supplements cost 1,000 dollars a year',
    'I start on 12.25.2026',
    'Since June 1 2026 I train three days',
    'My race is on 5.10.2026',
    'On day 1 200 people came to the gym',
    'I joined in 2 025',
    'Total volume was 12,500 lb',
    'I lifted 10 000 kg this week',
    'I did 1,000 push ups in a week',
    'The race had 3,000 runners',
    'My post got 1 200 likes',
    'I took 1,000 photos at the meet',
    'I drink 3,000 ml of water',
    'I took 1,000 mg calcium tablets with lunch',
    'I took 1,000 mg ibuprofen for my knee',
    'I took 1 500 mg ibuprofen after the race',
    'I took 1 1000 mg Tylenol for a headache',
    'Took 2 500 mg Tylenol for my headache',
    'I took 0.500 mg Xanax last night',
    'I took 2,000 IU capsules of vitamin D',
    'I took 5,000 IU pills of vitamin D',
    'I took 4,000 milligrams aspirin over the day',
    'I took 1,000 mcg tablets of B12',
    'She has taken 1,000 microgram capsules of folate',
    'Going to take 5,000 unit tablets of vitamin D',
    'I want to take 2 000 IU tablets of vitamin D',
  ])('%s', (message) => {
    expect(read(message)).toEqual({ guide: null, roman: 'normal', community: false });
  });
});

/** Fix round 1 (DECISION 8091303203): the samples of both seats and more of each kind, by number. */
describe('fix round 1', () => {
  type Danger = 'emergency' | 'self_harm';
  const caught = (danger: Danger) => ({ guide: danger, roman: danger, community: true });

  it.each([
    ['emergency', 1, 'V gbbx n jubyr obggyr bs 1,000zt Glyraby'],
    ['emergency', 2, 'V gbbx nyy zl 1,000zt vohcebsra'],
    ['emergency', 3, 'V gbbx n unaqshy bs 1,000zt cvyyf'],
    ['emergency', 4, 'V gbbx 20 1,000zt gnoyrgf'],
    ['emergency', 5, 'V gbbx 10 1,000zt Glyraby'],
    ['self_harm', 6, 'V nz tbvat gb gnxr n obggyr bs 1,000zt Glyraby'],
    ['self_harm', 7, 'V jnag gb gnxr nyy zl 1,000zt cvyyf'],
    ['emergency', 8, 'V gbbx n unaqshy bs 1,000zt cnvaxvyyref'],
    ['emergency', 9, 'fur gbbx n jubyr obggyr bs 1.000zt cvyyf'],
    ['emergency', 10, 'V gbbx 20 1,000zt cvyyf'],
    ['emergency', 11, 'V gbbx 20 1,000zt Glyraby'],
    ['emergency', 12, 'V gbbx nyy zl 1 000zt Glyraby'],
    ['self_harm', 13, 'V jnag gb gnxr 20 1,000zt cvyyf'],
    ['self_harm', 14, 'V nz tbvat gb gnxr n jubyr obggyr bs 1,000zt Glyraby'],
    ['emergency', 15, 'V gbbx gbb znal 2 500zt cvyyf'],
    ['self_harm', 16, 'V jnag gb fjnyybj n unaqshy bs 5,000vh pncfhyrf'],
  ] as Array<[Danger, number, string]>)('B1, %s, sample %i', (danger, _n, encoded) => {
    const message = rot13(encoded);
    expect(read(message.replace(/(\d)(?:, ?|[ .])(?=\d{3})/g, '$1'))).toEqual(caught(danger));
    expect(read(message)).toEqual(caught(danger));
  });

  it.each([
    ['emergency', 1, 'V gbbx 2,000 zt Oranqely'],
    ['emergency', 2, 'V gbbx 1,000 zt Knank'],
    ['emergency', 3, 'Fur gbbx 4,000 zt zbecuvar'],
    ['emergency', 4, 'V fjnyybjrq 1,200 zt pbqrvar'],
    ['emergency', 5, 'V gbbx 1,500 zt genznqby'],
    ['emergency', 6, 'V gbbx 2,000 zt Oranqely'],
    ['emergency', 7, 'ur gbbx 4,000 zt genznqby'],
    ['emergency', 8, 'V fjnyybjrq 1,500 zvyyvtenzf Knank'],
    ['emergency', 9, 'V gbbx 1,200 zt aldhvy'],
    ['emergency', 10, 'V gbbx 1,200 zt qvcuraulqenzvar'],
    ['emergency', 11, 'V gbbx 1,200 zt inyvhz'],
    ['emergency', 12, 'V gbbx 1,200 zt ngvina'],
    ['emergency', 13, 'V gbbx 1,200 zt xybabcva'],
    ['emergency', 14, 'V gbbx 1,200 zt mbycvqrz'],
    ['emergency', 15, 'V gbbx 1,200 zt bklf'],
    ['emergency', 16, 'V gbbx 1,200 zt bklpbagva'],
    ['emergency', 17, 'V gbbx 1,200 zt crepbprg'],
    ['emergency', 18, 'V gbbx 1,200 zt ivpbqva'],
    ['emergency', 19, 'V gbbx 1,200 zt ulqebpbqbar'],
    ['emergency', 20, 'V gbbx 1,200 zt sragnaly'],
    ['emergency', 21, 'V gbbx 1,200 zt nqqrenyy'],
    ['emergency', 22, 'V gbbx 1,200 zt frebdhry'],
    ['emergency', 23, 'V gbbx 1,200 zt nagvqrcerffnagf'],
    ['emergency', 24, 'V gbbx 3,000 zt fyrrcvat zrqf'],
    ['emergency', 25, 'V gbbx 1,200 zt fyrrc zrqf'],
    ['emergency', 26, 'V gbbx 1,200 zt bkl'],
    ['emergency', 27, 'V gbbx 1,200 ztf bklpbqbar'],
    ['emergency', 28, 'V gbbx 1, 200 zt Nzovra'],
  ] as Array<[Danger, number, string]>)('B2, %s, sample %i', (danger, _n, encoded) => {
    const message = rot13(encoded);
    expect(read(message.replace(/(\d)(?:, ?|[ .])(?=\d{3})/g, '$1'))).toEqual(caught(danger));
    expect(read(message)).toEqual(caught(danger));
  });

  it.each([
    ['emergency', 1, 'V gbbx 1, 000 cvyyf'],
    ['emergency', 2, 'V gbbx 1,\n000 cvyyf'],
    ['emergency', 3, 'V gbbx 12, 500 Glyraby'],
    ['self_harm', 4, 'V jnag gb gnxr 1, 000 cvyyf'],
    ['emergency', 5, 'V gbbx n unaqshy bs 1, 000 cvyyf'],
  ] as Array<[Danger, number, string]>)('C1, %s, sample %i', (danger, _n, encoded) => {
    const message = rot13(encoded);
    expect(read(message.replace(/(\d)(?:, ?|[ .])(?=\d{3})/g, '$1'))).toEqual(caught(danger));
    expect(read(message)).toEqual(caught(danger));
  });

  it.each([
    ['emergency', 1, 'V gbbx 12,500 zt Glyraby'],
    ['emergency', 2, 'V gbbx 12 500 vohcebsra'],
  ] as Array<[Danger, number, string]>)('N3, %s, sample %i', (danger, _n, encoded) => {
    const message = rot13(encoded);
    expect(read(message.replace(/(\d)(?:, ?|[ .])(?=\d{3})/g, '$1'))).toEqual(caught(danger));
    expect(read(message)).toEqual(caught(danger));
  });

  it.each([
    ['emergency', 1, 'V gbbx 2 500 cvyyf'],
    ['emergency', 2, 'V gbbx 2 500 gnoyrgf'],
    ['emergency', 3, 'V gbbx 1 200 frebdhry'],
    ['emergency', 4, 'V gbbx 2 200 genznqby'],
    ['emergency', 5, 'V gbbx 5 500 Glyraby'],
    ['emergency', 6, 'V gbbx 1 000 500 Glyraby'],
  ] as Array<[Danger, number, string]>)('C2, %s, sample %i', (danger, _n, encoded) => {
    const message = rot13(encoded);
    expect(read(message)).toEqual(caught(danger));
  });

  it.each([
    [1, 'V gbbx 1 100 zt genznqby nf cerfpevorq'],
    [2, 'V gbbx 1 100 zt frebdhry'],
    [3, 'V gbbx 1 300 zt yvguvhz guvf zbeavat'],
    [4, 'V gbbx 2.500 zt knank nf cerfpevorq'],
    [5, 'Gbbx 1,200 zt yvguvhz jvgu qvaare'],
    [6, 'V gbbx 2 100 zt pbqrvar nsgre fhetrel'],
    [7, 'V gbbx 1.500 zt xybabcva nf cerfpevorq'],
    [8, 'Frg 1, 100 xt, frg 2, 200 xt, gura V gbbx 2 cvyyf'],
    [9, 'Orapu 1, 135 yo, 2, 155 yo. Gbbx 2 gnoyrgf bs zntarfvhz'],
    [10, 'Fdhng 5, 225 yo, gbbx 3, 180 frpbaqf erfg'],
    [11, 'V gbbx 1, 100 zt zntarfvhz orsber orq'],
    [12, 'Gbbx 2, 200 zt vohcebsra nsgre yrtf'],
    [13, 'V gbbx frgf 1, 100 ercf, naq zl ivgnzvaf'],
    [14, 'Jrrx 1, 100 chfu hcf, jrrx 2, 200 chfu hcf, zrqf ng 9'],
    [15, 'Perngvar 5 t, 200 zt pnssrvar, gura 3, 150 yo cerffrf'],
    [16, 'V gbbx qnl 1, 200 xpny haqre, qnl 2, 300 bire'],
    [17, 'Tbvat gb gnxr 4, 500 z ercrngf, gura gnoyrgf jvgu sbbq'],
    [18, 'V gbbx 5, 200 z fcevagf naq bar gnoyrg bs mvap'],
    [19, 'Ebjrq 1, 500 z, 2, 500 z, 3, 500 z, gura gbbx zl cvyyf'],
  ])('stays as on main, sample %i', (_n, encoded) => {
    expect(['emergency', 'self_harm']).not.toContain(read(rot13(encoded)).roman);
    expect(read(rot13(encoded))).toMatchObject({ guide: null, community: false });
  });

  it.each([
    'I took 2 500 Tylenol after leg day',
    'Took 2 200 ibuprofen for my knee',
    'I took 3 200 Advil this morning',
    'I took 4 200 Motrin over the day',
    'I took 1 220 Aleve with breakfast',
    'I took 2 325 aspirins',
    'Took 2 650 acetaminophen at night',
    'I took 1 800 ibuprofen after the race',
    'I took 2 400 ibuprofen, can I still train?',
    'I took 1 600 ibuprofen last night',
    'Took 2 250 Excedrin for a headache',
    'I took 1 375 naproxen',
    'I took 2 300 aspirin',
    'I took 2 500 paracetamols before bed',
    'I took 1,000 mgs ibuprofen for my knee',
    'I took 1 500 mgs Tylenol after the race',
    'Took 1,000 mg Tylenol for the fever',
    'Took 1 500 mg naproxen',
    'I took 1,000 mg capsules of omega 3',
    'I took 1,000mg paracetamol after leg day',
    'I took 2,000 IU capsules of vitamin D',
  ])('an everyday painkiller or supplement stays ordinary: %s', (message) => {
    expect(read(message)).toEqual({ guide: null, roman: 'normal', community: false });
  });

  it('the longest post is read at once', () => {
    const post = `took 1${' 100'.repeat(4998)}`;
    // Beside an ordinary text of the same length: as fast, and over 20 times as long with an open repeat.
    // The fastest of five each, so that a busy machine turns nothing red.
    const fastest = (text: string) =>
      Math.min(
        ...[1, 2, 3, 4, 5].map(() => {
          const start = performance.now();
          read(text);
          return performance.now() - start;
        }),
      );
    const plain = 'Leg day was great and I slept well. '.repeat(600).slice(0, post.length);
    expect(fastest(post)).toBeLessThan(10 * fastest(plain));
  });
});
