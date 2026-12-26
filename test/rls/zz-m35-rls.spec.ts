jest.mock('../../src/checkout/dunning-v2/unpaid-plan-pieces', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/dunning-v2/unpaid-plan-pieces.ts",
    "if (!at || at < closed_since || (c.locked_out_at ?? closed_since) > now) return [];",
    "",
  ),
);
import './unpaid-choice-rls.spec';
