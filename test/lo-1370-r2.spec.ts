/** LO round 2 on growth-project-backend#1370: what a client sees for one portion, foods typed in part from the label. */
import { cells, per100, shown } from './ls-1370-r1.build';

/** A food whose label [kcal, protein, carbs, fat] is divided by the portion, but for the places typed as they are. */
const food = (words: string, size: number, label: number[], asTyped: number[]) =>
  cells(
    '0818290012791',
    'Food',
    'Gold',
    words,
    String(size),
    label.map((v, i) => (asTyped.includes(i) ? String(v) : per100(v, size))),
  );
const off = (got: ReturnType<typeof shown>, label: number[]) =>
  got &&
  [got.kcal, got.protein, got.carbs, got.fat].map((v, i) => Math.round((v - label[i]) * 10) / 10);

describe('C1: one number typed as it is, the calories of the portion tell', () => {
  it.each<[string, number, number[], number[]]>([
    ['1 container (150 g)', 150, [110, 12, 15, 0], [1]],
    ['1 slice (28 g)', 28, [110, 7, 0, 9], [1]],
    ['1 stick (28 g)', 28, [80, 7, 0, 6], [1]],
    ['1 cup (240 ml)', 240, [70, 2, 2, 6], [1, 2]],
  ])('%s of %s: no portion', (words, size, label, asTyped) => {
    expect(off(shown(food(words, size, label, asTyped)), label)).toBeNull();
  });
});

describe('C2: the calories typed as they are, the rest divided', () => {
  it.each<[string, number, number[]]>([
    ['1 container (150 g)', 150, [110, 13, 14, 0]],
    ['1 bar (60 g)', 60, [200, 21, 22, 8]],
    ['4 oz (112 g)', 112, [170, 21, 0, 9]],
  ])('%s of %s: no portion', (words, size, label) => {
    expect(off(shown(food(words, size, label, [0])), label)).toBeNull();
  });
});

describe('the four bottles, typed from the makers labels', () => {
  const bottles: [string, number, number[]][] = [
    ['Core Power chocolate', 414, [170, 26, 8, 4.5]],
    ['Core Power vanilla', 414, [170, 26, 6, 4.5]],
    ['Elite chocolate', 414, [230, 42, 9, 3.5]],
    ['Elite vanilla', 414, [230, 42, 8, 3.5]],
    ['Nutrition Plan chocolate', 340, [150, 30, 4, 2.5]],
  ];
  const spellings = (n: number, oz: string) => [
    `1 bottle (${n} ml)`,
    `1 bottle (${n} g)`,
    `${n}mL`,
    `1 Bottle (${oz} fl oz) (${n} ml)`,
  ];
  it.each(
    bottles.flatMap(([name, n, label]) =>
      spellings(n, n === 414 ? '14' : '11.5').map((w): [string, string, number, number[]] => [
        name,
        w,
        n,
        label,
      ]),
    ),
  )('%s, %s', (_name, words, size, label) => {
    const got = shown(food(words, size, label, []));
    expect(got?.words).toMatch(new RegExp(`${size}\u00a0ml`));
    const [kcal, ...grams] = off(got, label) ?? [99];
    expect(Math.abs(kcal)).toBeLessThanOrEqual(2);
    expect(grams.every((g) => Math.abs(g) <= 0.3)).toBe(true);
  });
});
