jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "if (!archived_at) {",
    "if (archived_at === undefined) {",
  ),
);
import './unpaid-choice-rls.spec';
