jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/client-billing.service.ts",
    "data: { phase: 'left_as_paid', completed_at: new Date() },",
    "data: { phase: 'left_as_paid' },",
  ),
);
import './unpaid-choice-rls.spec';
