// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "'20 * * * *'", "'25 * * * *'"),
);
only(new RegExp("at 20 past"));
require('./unpaid-alert-rls.spec');
