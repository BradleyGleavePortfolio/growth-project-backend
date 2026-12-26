jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "if (!live.every((p) => isFreeOf(p, coach_id))) throw notWaiting();",
    "",
  ),
);
import './unpaid-choice-rls.spec';
