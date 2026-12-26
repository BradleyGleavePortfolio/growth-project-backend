jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "    const [entry] = await this.entries(tx, coach.id, client_id);\n    if (!entry?.plans.some((p) => p.purchase_id === purchase_id))",
    "    const entry = { plans: [{ purchase_id, entered_at: cycle_entered_at }] };\n    if (!entry)",
  ),
);
import './unpaid-choice-rls.spec';
