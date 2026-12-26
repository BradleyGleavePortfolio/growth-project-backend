jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "client: { id: clientId, coach_id: coachId, archived_at",
    "client: { id: clientId, archived_at",
  ),
);
import './unpaid-choice-rls.spec';
