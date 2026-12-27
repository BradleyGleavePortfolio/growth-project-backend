/** CLIP-TOOLS-BE: which bought film belongs to which exercise. */
import {
  houseIds,
  idsFrom,
  match,
  OUR_NAMES,
  SELLERS,
  type SellerList,
  wanted,
} from '../../scripts/clips/clip-map';

const { first, second } = SELLERS;
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const files = (...labels: string[]) => labels.map((label) => ({ label }));
const found = (labels: string[], which = 'all', seller = first) => {
  const { hits, strange } = match(files(...labels), wanted(seller, which).rows, seller);
  const plain = (some: { label: string }[]) => some.map((file) => file.label);
  return {
    hits: Object.fromEntries([...hits].map(([film, some]) => [film, plain(some)])),
    strange: plain(strange),
  };
};

describe('the lists of the two sellers', () => {
  it.each([
    ['first', 266, 38],
    ['second', 285, 49],
  ])('%s: %i the same movement and %i close, each id once and in our list', (name, same, close) => {
    const list = SELLERS[name];
    const all = [...Object.keys(list.same), ...Object.keys(list.close)];
    expect(Object.keys(list.same)).toHaveLength(same);
    expect(Object.keys(list.close)).toHaveLength(close);
    expect(new Set(all).size).toBe(same + close);
    expect(all.filter((id) => !OUR_NAMES.has(id))).toEqual([]);
    expect(Object.values({ ...list.same, ...list.close }).filter((film) => !film.trim())).toEqual(
      [],
    );
  });

  it('names each film so that no two of one seller read as one', () => {
    for (const list of [first, second]) {
      const films = [...new Set([...Object.values(list.same), ...Object.values(list.close)])];
      const every: SellerList = { ...list, closeAllowed: Object.keys(list.close) };
      const { hits, strange } = found(
        films.map((film) => `${film}.mp4`),
        'all',
        every,
      );
      expect(strange).toEqual([]);
      expect(hits).toEqual(Object.fromEntries(films.map((film) => [film, [`${film}.mp4`]])));
    }
  });
});

describe('what a run may use', () => {
  it('a close film is used only after its yes, and never when only the same are asked for', () => {
    for (const list of [first, second]) {
      expect(list.closeAllowed).toEqual([]);
      const before = wanted(list, 'all');
      expect(before.rows.filter((row) => row.close)).toEqual([]);
      expect(ids(before.waiting).sort()).toEqual(Object.keys(list.close).sort());
      const [id] = Object.keys(list.close);
      const after = { ...list, closeAllowed: [id] };
      expect(ids(wanted(after, 'all').rows)).toContain(id);
      expect(ids(wanted(after, id).rows)).toEqual([id]);
      expect(ids(wanted(after, 'same').rows)).not.toContain(id);
      expect(ids(wanted(list, id).rows)).toEqual([]);
    }
  });

  it('house is every exercise of the house programs that has a film, read from the programs', () => {
    expect(houseIds()).toHaveLength(22);
    expect(houseIds()).toEqual(expect.arrayContaining(['push-003', 'core-001', 'mob-006']));
    expect(wanted(first, 'house').rows).toHaveLength(21);
    expect(wanted(first, 'house').none).toEqual(['mob-006']);
    expect(wanted(second, 'house').rows).toHaveLength(20);
  });

  it('takes ids with commas or spaces, each once, and stops at one that is not ours', () => {
    expect(idsFrom(' push-003, core-001  push-003 ')).toEqual(['push-003', 'core-001']);
    expect(() => idsFrom('push-003, push-999')).toThrow('1 of these ids are not in our list');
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

  it.each([
    'push-up-front.mp4',
    'push-up-female.mp4',
    'Female/push-up.mp4',
    'wide push.mp4',
    '90.mp4',
  ])('%s is not', (label) =>
    expect(found([label], 'push-003')).toEqual({ hits: {}, strange: [label] }),
  );

  it('the film with the female figure is another film', () => {
    const dip = second.same['push-009'];
    expect(dip).toBe('Chest Dip Bodyweight_Female');
    const labels = ['chest dip bodyweight.mp4', 'Chest-Dip-Bodyweight-FEMALE 1080p.mp4'];
    expect(found(labels, 'push-009', second)).toEqual({
      hits: { [dip]: [labels[1]] },
      strange: [labels[0]],
    });
    expect(found(['Female/Chest Dip Bodyweight.mp4'], 'push-009', second).strange).toEqual([]);
    expect(found(['Male and Female/Push ups bodyweight.mp4'], 'push-003', second).strange).toEqual(
      [],
    );
  });

  it('an exact name goes before one with a number behind it', () => {
    expect(found(['push-up-2.mp4', 'A/push-up.mp4', 'B/push-up.mp4']).hits).toEqual({
      [pushUp]: ['A/push-up.mp4', 'B/push-up.mp4'],
    });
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
