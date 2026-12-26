jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "archived_at: null, deleted_at: null }",
    "archived_at: null }",
  ),
);
import './unpaid-choice-rls.spec';
