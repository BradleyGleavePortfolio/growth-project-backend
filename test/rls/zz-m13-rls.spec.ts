jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "const { outcome } = await this.billing.cancelPlan(client_id, id, undefined, 'leave');",
    "const outcome = String(id && '');",
  ),
);
import './unpaid-choice-rls.spec';
