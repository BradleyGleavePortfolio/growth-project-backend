// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "data: { notification_id: null },", "data: {},"),
);
only(new RegExp("^1:"));
require('./unpaid-alert-rls.spec');
