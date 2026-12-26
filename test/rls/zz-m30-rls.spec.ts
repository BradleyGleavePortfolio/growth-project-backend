jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "      if (whenPaid === 'leave') return this.leavePaid(purchase, null, null);\n",
    "",
  ),
);
import './unpaid-choice-rls.spec';
