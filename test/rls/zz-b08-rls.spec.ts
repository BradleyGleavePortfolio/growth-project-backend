jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/client-billing.service.ts", "if (pending) {\n        await this.prisma.clientBillingOperation.update({", "if (pending && !purchaseId) {\n        await this.prisma.clientBillingOperation.update({"),
);
import './unpaid-choice-rls.spec';
