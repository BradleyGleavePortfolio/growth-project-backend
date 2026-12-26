jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "      await tx.unpaidPlanChoice.deleteMany({ where: undoneRemoveOf(purchase) });\n",
    "",
  ),
);
import './unpaid-choice-rls.spec';
