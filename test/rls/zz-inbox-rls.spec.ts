// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/notifications/current-coach-inbox', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/notifications/current-coach-inbox.ts", "equals: UNPAID_PLANS_ROW_TYPE", "equals: 'none'"),
);
only(new RegExp("^3:"));
require('./unpaid-alert-rls.spec');
