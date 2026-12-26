jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "const undone = { client_id, coach_id, done_at: null };", "const undone = { client_id, coach_id, purchase_id: row.purchase_id, done_at: null };"),
);
import './unpaid-choice-rls.spec';
import './ls-1447-attack-rls.spec';
