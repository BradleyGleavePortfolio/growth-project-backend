jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "p.ended && paid.some(", "paid.some("),
);
import './lo-1447-r1-rls.spec';
