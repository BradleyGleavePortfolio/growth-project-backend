jest.mock('../../src/checkout/client-billing.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/client-billing.service.ts", '', "\nexport class PaidMeanwhileError extends ConflictException { constructor() { super({ code: 'PAID_MEANWHILE' }); } }\n", 'test/rls/zz-main-client-billing.txt'),
);
import './unpaid-choice-rls.spec';
