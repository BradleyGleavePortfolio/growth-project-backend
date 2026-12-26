jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "if (!fresh || moved || isInProgress(err)) throw pending();",
    "",
  ),
);
import './unpaid-choice-rls.spec';
