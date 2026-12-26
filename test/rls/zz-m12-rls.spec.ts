jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "ORDER BY d.\"id\" FOR UPDATE OF d`",
    "ORDER BY d.\"id\"`",
  ),
);
import './unpaid-choice-rls.spec';
