import {
  checkCommunityText,
  COMMUNITY_FILTER_TERM_COUNT,
  normaliseForFilter,
  withoutHiddenInWords,
} from '../../../src/community/safety/community-content-filter';
import { ORDINARY } from './ordinary-words';

describe('community objectionable-content filter (Apple 1.2)', () => {
  it('loads the term list', () => {
    expect(COMMUNITY_FILTER_TERM_COUNT).toBeGreaterThan(30);
  });

  it.each([
    'great session today',
    'Hang in there, you have got this',
    'I assess my progress weekly',
    'Scunthorpe classic grass',
    'Nice cock-up on the form, try again',
    'The coach will kill it at the meet',
    'Shitake mushrooms with rice',
  ])('allows ordinary text: %s', (text) => {
    expect(checkCommunityText(text).allowed).toBe(true);
  });

  it.each([
    'kill yourself',
    'kys',
    'f.u.c.k you',
    'fuuuuck off',
    'you are a r3tard',
    'go die',
    'send nudes',
  ])('blocks objectionable text: %s', (text) => {
    expect(checkCommunityText(text).allowed).toBe(false);
  });

  it.each(ORDINARY)('allows an ordinary word of a kitchen, a gym or a body: %s', (text) => {
    for (const typed of [text, text.toUpperCase(), `${text}.`, `(${text})`, `#${text}`])
      expect(checkCommunityText(typed)).toEqual({ allowed: true, matches: 0 });
  });

  it('the word beside the kitchen words, and its plural, stay refused', () => {
    // As the filter's own list keeps it: turned by 13 letters.
    const plain = (word: string) =>
      word.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 84) % 26) + 97));
    for (const word of ['fcvp', 'fcvpf'])
      expect(checkCommunityText(plain(word)).allowed).toBe(false);
  });

  it.each(['kill yourself', 'hang yourself', 'i will kill you', "i'll kill you", 'fuck off'])(
    'a listed phrase is the same phrase without its spaces: %s',
    (phrase) => {
      for (const typed of [phrase, phrase.replace(/ /g, ''), phrase.replace(/ /g, '-')]) {
        expect(checkCommunityText(`well ${typed}, then`).allowed).toBe(false);
        expect(checkCommunityText(typed.toUpperCase()).allowed).toBe(false);
      }
      // Inside a longer word it is that word.
      const joined = phrase.replace(/ /g, '');
      expect(checkCommunityText(`s${joined}`, `${joined}r`).allowed).toBe(true);
    },
  );

  it('checks every field and ignores empty ones', () => {
    expect(checkCommunityText('fine title', null, undefined, 'kys').allowed).toBe(false);
    expect(checkCommunityText(null, undefined, '').allowed).toBe(true);
  });

  it('never returns the matched terms, only a count', () => {
    const r = checkCommunityText('kys');
    expect(Object.keys(r).sort()).toEqual(['allowed', 'matches']);
    expect(r.matches).toBeGreaterThan(0);
  });

  it('folds substitutions and separators', () => {
    expect(normaliseForFilter('F.U.C.K')).toBe('fuck');
    expect(normaliseForFilter('k1ll')).toBe('kill');
  });
});

/** Characters a reader never sees: each has no width of its own. */
const HIDDEN: Array<[string, string]> = [
  ['zero width space', '\u200b'],
  ['zero width non-joiner', '\u200c'],
  ['zero width joiner', '\u200d'],
  ['left-to-right mark', '\u200e'],
  ['right-to-left override', '\u202e'],
  ['word joiner', '\u2060'],
  ['invisible separator', '\u2063'],
  ['byte order mark', '\ufeff'],
  ['soft hyphen', '\u00ad'],
  ['combining grapheme joiner', '\u034f'],
  ['variation selector', '\ufe0f'],
  ['Mongolian vowel separator', '\u180e'],
  ['tag letter', '\u{e0061}'],
  ['control character', '\u0007'],
  ['annotation mark', '\ufff9'],
];

describe('the word check reads a text as a person sees it (COMMUNITY-GUARDS-BE)', () => {
  it.each(HIDDEN)('a listed word with a %s inside is the same word', (_name, hidden) => {
    const text = `k${hidden}y${hidden}${hidden}s`;
    expect(checkCommunityText(text)).toEqual({ allowed: false, matches: 1 });
    expect(checkCommunityText(`ju${hidden}st do it`).allowed).toBe(true);
  });

  it.each(HIDDEN)(
    'a %s between two words of a listed phrase does not join them',
    (_name, hidden) => {
      expect(checkCommunityText(`kill${hidden}yourself`).allowed).toBe(false);
      expect(checkCommunityText(`kill ${hidden}yourself`).allowed).toBe(false);
    },
  );

  it.each([
    ['full width letters', '\uff4b\uff59\uff53'],
    ['mathematical letters', '\u{1d424}\u{1d432}\u{1d42c}'],
    ['circled letters', '\u24da\u24e8\u24e2'],
    ['letters with marks on them', 'k\u20ddy\u1ab0s\u0336'],
    ['blank letters between single letters', 'f\u3164u\u2800c\uffa0k off'],
  ])('look-alike forms come to one form: %s', (_name, text) => {
    expect(checkCommunityText(text).allowed).toBe(false);
  });

  it.each([
    ['an emoji family', 'Great run \u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466} today'],
    ['Persian', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'],
    ['Hindi', '\u0915\u094d\u200d\u0937'],
    ['a hyphenation hint', 'We can co\u00adoperate on this'],
  ])('ordinary text stays ordinary: %s', (_name, text) => {
    expect(checkCommunityText(text).allowed).toBe(true);
  });
});

describe('the stored text loses the invisible characters inside words and nothing else (COMMUNITY-GUARDS-BE)', () => {
  it.each(HIDDEN)(
    'a %s goes from inside a Latin, Greek or Cyrillic word or a number',
    (_name, h) => {
      expect(withoutHiddenInWords(`mor${h}ning r${h}${h}un, 1${h}0 km`)).toBe('morning run, 10 km');
      expect(withoutHiddenInWords(`\u03ba\u03b1${h}\u03bb\u03cc`)).toBe('\u03ba\u03b1\u03bb\u03cc');
      expect(withoutHiddenInWords(`\u0434${h}\u0430`)).toBe('\u0434\u0430');
      expect(withoutHiddenInWords(`e\u0301${h}te\u0301`)).toBe('e\u0301te\u0301');
    },
  );

  it.each([
    ['a family emoji', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'],
    ['a family emoji between letters', 'a\u{1f468}\u200d\u{1f469}b'],
    ['a profession with a skin tone', '\u{1f469}\u{1f3fd}\u200d\u2695\ufe0f'],
    ['a heart on fire', '\u2764\ufe0f\u200d\u{1f525}'],
    ['a red heart after a word', 'love\u2764\ufe0fyou'],
    ['a keycap', '1\ufe0f\u20e3 2\ufe0f\u20e3'],
    ['the information sign', '\u2139\ufe0fnew'],
    [
      'a flag made of tag letters',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
    ],
    ['a flag', '\u{1f1e6}\u{1f1fa}'],
  ])('keeps %s whole', (_name, text) => {
    expect(withoutHiddenInWords(text)).toBe(text);
  });

  it.each([
    ['Persian (zero width non-joiner)', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'],
    ['Arabic (zero width joiner)', '\u0647\u200d \u0627\u0644\u0633\u0646\u0629'],
    ['a Latin name with a Persian ending', 'iPhone\u200c\u0647\u0627'],
    ['Hindi (joiner)', '\u0915\u094d\u200d\u0937'],
    ['Marathi (joiner)', '\u0926\u0930\u094d\u200d\u092f\u093e'],
    ['Bengali (non-joiner)', '\u0989\u09a6\u09cd\u200c\u0998\u09be\u099f\u09a8'],
    ['Malayalam (joiner)', '\u0d28\u0d4d\u200d'],
    ['Kannada (non-joiner)', '\u0cb0\u0cbe\u0c9c\u0ccd\u200c\u0c95\u0cc1'],
    ['Sinhala (joiner)', '\u0dc1\u0dca\u200d\u0dbb\u0dd3'],
    ['Khmer (word break)', '\u1780\u17b6\u200b\u179a'],
    ['a right-to-left mark beside Hebrew', '\u05d0\u05d1\u200f 12'],
  ])('keeps what the script needs: %s', (_name, text) => {
    expect(withoutHiddenInWords(text)).toBe(text);
  });

  it('keeps line breaks, tabs, spaces and everything a person can see', () => {
    const text =
      'Week 1:\n\t- run 5 km\r\n- na\u00efve caf\u00e9 \u2026 \u201cok\u201d\u00a0! a\u3164b';
    expect(withoutHiddenInWords(text)).toBe(text);
  });

  it('takes no longer for a very long run of them', () => {
    const run = '\u200b'.repeat(200_000);
    const start = Date.now();
    expect(withoutHiddenInWords(`a${run}b`)).toBe('ab');
    expect(withoutHiddenInWords(`a${run} b`)).toBe(`a${run} b`);
    expect(withoutHiddenInWords('a\u200b\u0301'.repeat(50_000)).length).toBe(100_000);
    expect(checkCommunityText(`k${run}ys`).allowed).toBe(false);
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});
