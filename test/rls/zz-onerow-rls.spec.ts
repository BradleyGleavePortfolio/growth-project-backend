// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "body: NEXT, payload, replaces }", "body: NEXT, payload }"),
);
only(new RegExp("^8:"));
require('./unpaid-alert-rls.spec');
