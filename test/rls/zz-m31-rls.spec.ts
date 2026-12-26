jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "if (period === 'paid' && leave) return await this.leavePaid(purchase, lease, opId);",
    "if (period === 'paid' && leave && !dispute) return await this.leavePaid(purchase, lease, opId);",
  ),
);
import './unpaid-choice-rls.spec';
