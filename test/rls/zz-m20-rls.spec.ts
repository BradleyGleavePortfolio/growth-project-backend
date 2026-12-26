jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "      await this.forget(row);\n      throw unreachable();",
    "      throw unreachable();",
  ),
);
import './unpaid-choice-rls.spec';
