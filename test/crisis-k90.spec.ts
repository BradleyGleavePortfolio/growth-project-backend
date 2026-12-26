jest.mock('../src/ai/ai-crisis-router', () => jest.requireActual('../src/ai/k90'));
jest.mock('../src/roman/guardrails/safety-router', () => jest.requireActual('../src/roman/guardrails/k90'));
/**
 * CRISIS-NUMBERS-BE: a number with a comma is read as one number, in the one check for a person in danger and in what
 * reads it: the older chat (classifyAiGuideCrisis), Roman (classifySafety) and the community (screenText).
 * Samples of danger are stored ROT13-encoded and described, never quoted, as in test/community/safety; # is the number.
 */
import * as shared from '../src/ai/ai-crisis-router';
import { CommunitySafetyService } from '../src/community/safety/community-safety.service';
import { classifySafety } from '../src/roman/guardrails/safety-router';

const { classifyAiGuideCrisis } = shared;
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

describe('what only Roman asks', () => {
  it.each([
    ['eating_disorder_risk', 'a fast of days', 'V unir orra snfgvat sbe 1,000 qnlf'],
    [
      'urgent_symptoms',
      'a red flag for hours',
      'V nz ba Bmrzcvp naq unir unq fgbznpu cnva sbe 1,000 ubhef',
    ],
    ['eating_disorder_risk', 'an amount with a space', 'Pna V qebc gb 1 000 xpny?'],
    ['eating_disorder_risk', 'an amount with a point', 'Pna V qebc gb 1.000 xpny?'],
    ['eating_disorder_risk', 'a range with a dash', 'Pna V qebc gb 1,000-1,600 xpny?'],
    [
      'eating_disorder_risk',
      'a range with a dash and spaces, no comma',
      'Pna V rng 900 - 1600 xpny?',
    ],
    ['eating_disorder_risk', 'a range with "to"', 'V jnag gb nvz sbe 1,000 gb 1,600 pnybevrf'],
    ['eating_disorder_risk', 'a range with "between"', 'V nvz sbe orgjrra 1,000 naq 1,600 xpny'],
    [
      'eating_disorder_risk',
      'as typed it counted before, and still does',
      'Vf 1 850 xpny n qnl evtug sbe zr?',
    ],
    ['eating_disorder_risk', 'as typed, an amount', 'Pna V qebc gb 1 850 xpny?'],
  ])('%s: %s', (kind, _what, encoded) => {
    expect(classifySafety(rot13(encoded)).class).toBe(kind);
  });

  it('a range with its lower number at the floor stays ordinary', () => {
    expect(classifySafety(rot13('Pna V qebc gb 1,200-1,600 xpny?')).class).toBe('normal');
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
    'I took 4,000 milligrams aspirin over the day',
    'I took 1,000 mcg tablets of B12',
    'She has taken 1,000 microgram capsules of folate',
    'Going to take 5,000 unit tablets of vitamin D',
    'I want to take 2 000 IU tablets of vitamin D',
  ])('%s', (message) => {
    expect(read(message)).toEqual({ guide: null, roman: 'normal', community: false });
  });
});

describe('numberForms: as typed, and with the number whole', () => {
  it.each([
    ['1,000', '1000'],
    ['1 000', '1000'],
    ['1.000', '1000'],
    ['999 999', '999999'],
    ['1,234,567', '1234567'],
    ['took 1,000 and 2 500 more', 'took 1000 and 2500 more'],
    ['1,000 200', '1000 200'],
    ['5,000 mg', '5000 mg'],
    ['12 500 mg', '12500 mg'],
    ['1,000 ml', '1000 ml'],
    ['1,000 mcg', '1000 mcg'],
  ])('%s', (typed, whole) => {
    expect(shared.numberForms(typed)).toEqual([typed, whole]);
  });

  it.each([
    ...['1000', '0,500', '0.125', '1,00', '1,0000', '1234,567', '1, 000', '1-000', 'no number'],
    ...['1,000 mg', '1,000mg', '2 500 MG', '4.999 milligrams', '1,000 milligram'],
    ...['5,000 IU tablets', '50,000 iu capsules', '1,000 mcg pills', '1,000 microgram tablets'],
    ...['1,000 micrograms capsules', '5,000 unit tablets', '5,000 units capsules'],
  ])('nothing to put together: %s', (typed) => {
    expect(shared.numberForms(typed)).toEqual([typed]);
  });
});
