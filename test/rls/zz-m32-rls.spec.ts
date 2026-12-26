jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "      await this.restoreAfterPayment(purchase, lease, true);\n    }\n    await this.fencedTx",
    "    }\n    await this.fencedTx",
  ),
);
import './unpaid-choice-rls.spec';
