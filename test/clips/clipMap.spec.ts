/** CLIP-TOOLS-BE: which bought film belongs to which exercise. */
import {
  houseIds,
  idsFrom,
  match,
  oneFilm,
  OUR_NAMES,
  SELLERS,
  type SellerList,
  wanted,
} from '../../scripts/clips/clip-map';

const { first } = SELLERS;
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const files = (...labels: string[]) => labels.map((label) => ({ label }));
const found = (labels: string[], which = 'all', seller = first) => {
  const { hits, strange } = match(files(...labels), wanted(seller, which).rows, seller);
  const plain = (some: { label: string }[]) => some.map((file) => file.label);
  return {
    hits: Object.fromEntries([...hits].map(([film, hit]) => [film, plain(hit.files)])),
    strange: plain(strange),
  };
};

describe('the list of a seller', () => {
  it('247 the same movement and 57 close, each id once and in our list', () => {
    const all = [...Object.keys(first.same), ...Object.keys(first.close)];
    expect(Object.keys(first.same)).toHaveLength(247);
    expect(Object.keys(first.close)).toHaveLength(57);
    expect(new Set(all).size).toBe(304);
    expect(all.filter((id) => !OUR_NAMES.has(id))).toEqual([]);
  });

  it('names each film, by its name and by its title, so that no two read as one', () => {
    const films = [...new Set([...Object.values(first.same), ...Object.values(first.close)])];
    expect(Object.keys(first.titles).filter((film) => !films.includes(film))).toEqual([]);
    const every: SellerList = { ...first, closeAllowed: Object.keys(first.close) };
    for (const nameOf of [(film: string) => film, (film: string) => first.titles[film] ?? film]) {
      const labels = films.map((film) => `${nameOf(film)}.mp4`);
      const { hits, strange } = found(labels, 'all', every);
      expect(strange).toEqual([]);
      expect(hits).toEqual(Object.fromEntries(films.map((film, i) => [film, [labels[i]]])));
    }
  });

  it.each([
    ['push-005', 'dumbbell-seated-overhead-press'],
    ['core-005', 'cable-pallof-press'],
    ['core-012', 'pallof-press'],
    ['legs-005', 'dumbbell-walking-lunges'],
    ['push-026', 'single-arm-landmine-press'],
    ['pull-004', 'dumbbell-row-unilateral'],
    ['pull-006', 'machine-face-pulls'],
    ['bw-085', 'towel-slide-leg-curl'],
    ['pull-025', 'band-kneeling-pulldown'],
    ['push-036', 'machine-seated-lateral-raise'],
    ['legs-006', 'dumbbell-bulgarian-split-squat'],
  ])('%s has the film that shows our own steps: %s', (id, film) =>
    expect(first.same[id]).toBe(film),
  );

  it.each(['cardio-013', 'mob-041', 'mob-024', 'legs-067', 'legs-020', 'legs-031', 'legs-060'])(
    '%s shows another movement than our steps and waits for a yes',
    (id) => expect(first.close[id]).toBeTruthy(),
  );
  it.each([
    ...['push-027', 'push-028', 'bw-078', 'arms-017', 'mob-033'],
    ...['bw-088', 'pull-031', 'mob-004', 'mob-025', 'full-001'],
  ])('%s shows another position or tool than our steps and waits for a yes', (id) =>
    expect(first.close[id]).toBeTruthy(),
  );
});

describe('what a run may use', () => {
  it('a close film is used only after its yes, and never when only the same are asked for', () => {
    expect(first.closeAllowed).toEqual([]);
    const before = wanted(first, 'all');
    expect(before.rows.filter((row) => row.close)).toEqual([]);
    expect(ids(before.waiting).sort()).toEqual(Object.keys(first.close).sort());
    const [id] = Object.keys(first.close);
    const after = { ...first, closeAllowed: [id] };
    expect(ids(wanted(after, 'all').rows)).toContain(id);
    expect(ids(wanted(after, id).rows)).toEqual([id]);
    expect(ids(wanted(after, 'same').rows)).not.toContain(id);
    expect(ids(wanted(first, id).rows)).toEqual([]);
    expect(['house', 'same', 'all', id].map((which) => wanted(first, which).named)).toEqual([
      ...[false, false, false],
      true,
    ]);
  });

  it('house is every exercise of the house programs that has a film, read from the programs', () => {
    expect(houseIds()).toHaveLength(22);
    expect(houseIds()).toEqual(expect.arrayContaining(['push-003', 'core-001', 'mob-006']));
    expect(wanted(first, 'house').rows).toHaveLength(21);
    expect(wanted(first, 'house').none).toEqual(['mob-006']);
  });

  it('takes ids with commas or spaces, each once, and names those that are not ours', () => {
    expect(idsFrom(' push-003, core-001  push-003 ')).toEqual(['push-003', 'core-001']);
    expect(() => idsFrom('push-003, push-999 legs-998')).toThrow(
      /^these are not in our list: push-999, legs-998$/,
    );
    // The log is public: a word that has not the form of an id is not said again.
    expect(() => idsFrom('push-003, Private-Name')).toThrow(
      /^these are not in our list: a word that is no id$/,
    );
    expect(() => idsFrom(' , ')).toThrow('no ids were given');
  });
});

describe('finding a film by the name of its file', () => {
  const pushUp = first.same['push-003'];

  it.each([
    'push-up.mp4',
    'Push Up.MP4',
    'PUSH_UP.mov',
    'pushup.mp4',
    'Pack/Wide/Push-Up.mp4',
    'push-up-01.mp4',
    'push-up (1).mp4',
    'push-up_1080p.mp4',
    'push-up 1920x1080.mp4',
    'pushup1920x1080.mp4',
    'push-up-4K-60fps.mp4',
    'push-up-v2.mp4',
    'push-up version 2 HD.mp4',
    '001_push-up.mp4',
  ])('%s is the film of the Push Up', (label) => {
    expect(found([label])).toEqual({ hits: { [pushUp]: [label] }, strange: [] });
  });

  it.each(['push-up-front.mp4', 'push-up-female.mp4', 'wide push.mp4', 'push.mp4', '90.mp4'])(
    '%s is not',
    (label) => expect(found([label], 'push-003')).toEqual({ hits: {}, strange: [label] }),
  );

  it('a film is found by its public title too, and its own name goes first', () => {
    const labels = ['Front Plank on Elbows.mp4', 'front_plank.mp4', 'front plank on elbows 2.mp4'];
    const plank = first.same['core-001'];
    expect(found([labels[2]]).hits).toEqual({ [plank]: [labels[2]] });
    expect(found([labels[2], labels[0]]).hits).toEqual({ [plank]: [labels[0]] });
    expect(found(labels).hits).toEqual({ [plank]: [labels[1]] });
    expect(found(['Front Plank on.mp4', 'Plank on Elbows.mp4']).hits).toEqual({});
  });

  it('an exact name goes before one with a number behind it', () => {
    expect(found(['push-up-2.mp4', 'A/push-up.mp4', 'B/push-up.mp4']).hits).toEqual({
      [pushUp]: ['A/push-up.mp4', 'B/push-up.mp4'],
    });
  });

  it('knows one film in several shapes from two films', () => {
    expect(oneFilm(['a/push-up.mp4'])).toBe(true);
    expect(
      oneFilm(['Wide/push-up 1080p.mp4', 'Square/push-up.mov', 'No Logo/push-up-4K.mp4']),
    ).toBe(true);
    expect(oneFilm(['Bodyweight/push-up.mp4', 'Kettlebell/push-up.mp4'])).toBe(false);
    expect(oneFilm(['push-up 2.mp4', 'push-up 3 1080p.mp4'])).toBe(false);
  });

  it('a film of the list that this run does not ask for is not strange, one of no list is', () => {
    expect(found(['barbell-squat.mp4', 'juggling.mp4'], 'push-003')).toEqual({
      hits: {},
      strange: ['juggling.mp4'],
    });
  });

  it('a brand in nearly every name does not count, a word of a movement does', () => {
    const films = [...new Set(Object.values(first.same))].slice(0, 40);
    const branded = films.map((film) => `ACME_${film}_Studio.mp4`);
    expect(found([...branded, 'extra.mp4']).strange).toEqual(['extra.mp4']);
    expect(Object.keys(found([...branded, 'extra.mp4']).hits)).toHaveLength(40);
    const kettlebells = Array.from(
      { length: 30 },
      (_, i) => `kettlebell-thing-${'x'.repeat(i + 1)}.mp4`,
    );
    expect(found([...kettlebells, 'kettlebell-push-up.mp4']).hits).toEqual({});
  });
});
