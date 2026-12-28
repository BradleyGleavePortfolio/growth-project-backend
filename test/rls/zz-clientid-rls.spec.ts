// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "'s plan is unpaid`, client_id, ...SCREEN }", "'s plan is unpaid`, type: UNPAID_PLANS_ROW_TYPE, ...SCREEN }"),
);
only(new RegExp("goes to another coach"));
require('./unpaid-alert-rls.spec');
