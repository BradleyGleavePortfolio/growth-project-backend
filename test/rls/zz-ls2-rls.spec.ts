jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "if (gone) await this.forget(row);", ""),
);
import './unpaid-choice-rls.spec';
import './ls-1447-attack-rls.spec';
