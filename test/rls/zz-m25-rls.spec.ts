jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "        if (leave && fresh.status === 'paid') return await this.leavePaid(purchase, lease, opId);\n",
    "",
  ),
);
import './unpaid-choice-rls.spec';
