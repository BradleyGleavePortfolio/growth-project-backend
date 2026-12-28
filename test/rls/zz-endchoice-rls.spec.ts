// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "if (left === 0)", "if (left < 0)"),
);
only(new RegExp("^1:"));
require('./unpaid-alert-rls.spec');
