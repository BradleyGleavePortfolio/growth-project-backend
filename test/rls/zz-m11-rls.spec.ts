jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "if (!entry?.plans.some((p) => p.purchase_id === purchase_id))",
    "if (!entry)",
  ),
);
import './unpaid-choice-rls.spec';
