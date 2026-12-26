jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "            if (leave) return await this.leavePaid(purchase, lease, opId);\n            continue;",
    "            continue;",
  ),
);
import './unpaid-choice-rls.spec';
