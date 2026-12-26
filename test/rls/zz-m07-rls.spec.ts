jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "[GRANT_SOURCE.INVITE_FREE,",
    "[GRANT_SOURCE.INVITE_PREPAID, GRANT_SOURCE.INVITE_FREE,",
  ),
);
import './unpaid-choice-rls.spec';
