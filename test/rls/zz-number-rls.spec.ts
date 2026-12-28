// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "`${clients.length} unpaid plans`", "`${more.length} unpaid plans`"),
);
only(new RegExp("^3:"));
require('./unpaid-alert-rls.spec');
