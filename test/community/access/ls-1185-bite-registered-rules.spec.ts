import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { MUTATIONS, mutationTurnsRed, named, SOURCE_FORMS } from './ls-1185-bite-contract';

describe('LS-1185 independent bite positive controls', () => {
  it.each(
    named(
      MUTATIONS,
      'registered message ban/departure guard removed',
      'registered removed-message words exposed',
      'covered reaction rule (now a proof row) taken away again',
    ),
  )('%s turns the contract red', mutationTurnsRed, 120000);

  it('each of the eleven controls stands in exactly one of the three files', () => {
    const files = readdirSync(__dirname).filter((f) => /^ls-1185-bite-.*\.spec\.ts$/.test(f));
    expect(files).toHaveLength(3);
    // Without comments, so a control that is commented out counts as left out.
    const code = files
      .map((f) => readFileSync(join(__dirname, f), 'utf8'))
      .join('\n')
      .replace(/^\s*\/\/.*$|\/\*[\s\S]*?\*\//gm, '');
    const held = [...SOURCE_FORMS, ...MUTATIONS].map(([name]) => [
      name,
      code.split(`'${name}'`).length - 1,
    ]);
    expect(held.filter(([, times]) => times !== 1)).toEqual([]);
    expect(held).toHaveLength(11);
  });
});
