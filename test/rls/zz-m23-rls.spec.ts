jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "const leave = whenPaid === 'leave';",
    "const leave = whenPaid === undefined;",
  ),
);
import './unpaid-choice-rls.spec';
