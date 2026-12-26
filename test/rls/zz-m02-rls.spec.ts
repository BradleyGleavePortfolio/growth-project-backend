jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "coach_id: coachId, archived_at: null, deleted_at: null",
    "coach_id: coachId, deleted_at: null",
  ),
);
import './unpaid-choice-rls.spec';
