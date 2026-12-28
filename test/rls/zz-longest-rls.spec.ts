// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "due.slice(0, limit)", "due.reverse().slice(0, limit)"),
);
only(new RegExp("500 coaches"));
require('./unpaid-alert-rls.spec');
