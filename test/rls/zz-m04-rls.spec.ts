jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "      coach_user_id: coachId,\n      client: {",
    "      client: {",
  ),
);
import './unpaid-choice-rls.spec';
