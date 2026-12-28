// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "[FIRST_HOUR, LAST_HOUR] = [9, 20]", "[FIRST_HOUR, LAST_HOUR] = [8, 20]"),
);
only(new RegExp("^4:"));
require('./unpaid-alert-rls.spec');
