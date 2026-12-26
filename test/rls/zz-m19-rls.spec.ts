jest.mock('../../src/checkout/client-billing.reconciler', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.reconciler.ts",
    "await this.choices?.finishRemoves()",
    "await Promise.resolve(undefined as { finished: number; failed: number } | undefined)",
  ),
);
import './unpaid-choice-rls.spec';
