import { formTurnsRed, named, SOURCE_FORMS } from './ls-1185-bite-contract';

describe('LS-1185 independent bite positive controls', () => {
  it.each(named(SOURCE_FORMS, 'direct', 'delegate alias', 'bound method', 'helper one level down'))(
    'new unregistered %s read turns red and names the file',
    formTurnsRed,
    120000,
  );
});
