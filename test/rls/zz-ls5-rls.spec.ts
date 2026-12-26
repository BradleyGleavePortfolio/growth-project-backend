jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "client: { coach_id: coach.id, deleted_at: null }", "client: { deleted_at: null }"),
);
import './unpaid-choice-rls.spec';
import './ls-1447-attack-rls.spec';
