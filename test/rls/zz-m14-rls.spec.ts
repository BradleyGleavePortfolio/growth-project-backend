jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "new Set([...begun, ...closed].map((p) => p.purchase_id))",
    "new Set([row.purchase_id])",
  ),
);
import './unpaid-choice-rls.spec';
