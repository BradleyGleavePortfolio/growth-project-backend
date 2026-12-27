jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "client_user_id: { in: ids }, coach_user_id: coachId, ...PAID_WHERE", "client_user_id: { in: ids }, ...PAID_WHERE"),
);
import './lo-1447-r1-rls.spec';
