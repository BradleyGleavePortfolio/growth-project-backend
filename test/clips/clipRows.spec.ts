import { SELLERS } from '../../scripts/clips/clip-map';

const { same, close } = SELLERS.first;

describe('a film under "same" shows the movement of our own steps', () => {
  it.each([
    ['bw-117', 'push-up-plus'],
    ['mob-039', 'thoracic-extension-over-foam-roller'],
    ['legs-016', 'dumbbell-deadlift'],
    ['cardio-026', 'battle-ropes'],
  ])('%s does not play %s without a yes', (id, film) => {
    expect(same[id]).not.toBe(film);
  });

  it('legs-013, the Dumbbell Romanian Deadlift, has the film that shows its steps', () => {
    expect(same['legs-013']).toBe('dumbbell-deadlift');
    expect(close['legs-013']).toBeUndefined();
  });
});
