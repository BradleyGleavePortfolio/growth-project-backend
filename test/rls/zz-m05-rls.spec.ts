jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    " || !has.every((p) => isFreeOf(p, coachId))",
    "",
  ),
);
import './unpaid-choice-rls.spec';
