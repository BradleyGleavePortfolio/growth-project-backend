jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    " && !rowOf(rows, p)?.done_at",
    "",
  ),
);
import './unpaid-choice-rls.spec';
