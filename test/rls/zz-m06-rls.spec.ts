jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "p.coach_user_id === coachId && FREE_SOURCES",
    "FREE_SOURCES",
  ),
);
import './unpaid-choice-rls.spec';
