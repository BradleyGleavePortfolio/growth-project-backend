jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "coach_user_id: coachId, ...PAID_WHERE }", "coach_user_id: coachId }"),
);
import './lo-1447-r1-rls.spec';
