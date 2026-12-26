jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated(
    "src/checkout/unpaid-choice/unpaid-choice.service.ts",
    "if (!open.length || !has.length || !has.every((p) => isFreeOf(p, coachId))) return [];",
    "if (!open.length || !has.every((p) => isFreeOf(p, coachId))) return []; has.push(...(has.length ? [] : [{ client: { name: '' }, package: { name: '' } } as never]));",
  ),
);
import './unpaid-choice-rls.spec';
