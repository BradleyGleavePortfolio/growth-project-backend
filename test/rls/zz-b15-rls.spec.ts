jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "b.client_user_id === p.client_id && b.created_at", "b.created_at"),
);
import './lo-1447-r1-rls.spec';
