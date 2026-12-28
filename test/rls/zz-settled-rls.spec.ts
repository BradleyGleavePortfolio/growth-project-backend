// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "!rowOf(rows, p)?.done_at && !settled(p)", "!rowOf(rows, p)?.done_at"),
);
only(new RegExp("refunded; the client bought again"));
require('./unpaid-alert-rls.spec');
