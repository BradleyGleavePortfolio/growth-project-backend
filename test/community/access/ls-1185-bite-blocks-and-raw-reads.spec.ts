import {
  formTurnsRed,
  MUTATIONS,
  mutationTurnsRed,
  named,
  SOURCE_FORMS,
} from './ls-1185-bite-contract';

describe('LS-1185 independent bite positive controls', () => {
  it.each(named(SOURCE_FORMS, 'raw query', 're-exported helper'))(
    'new unregistered %s read turns red and names the file',
    formTurnsRed,
    120000,
  );
  it.each(named(MUTATIONS, 'outgoing block removed', 'incoming block removed'))(
    '%s turns the contract red',
    mutationTurnsRed,
    120000,
  );
});
