jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "await revokeGrantRows(\n      tx,",
    "await revokeGrantRows(\n      this.prisma,",
  ),
);
import './unpaid-choice-rls.spec';
