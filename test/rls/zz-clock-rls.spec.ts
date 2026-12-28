// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "zonedParts(at, zone)", "zonedParts(at, DEFAULT_COACH_TIMEZONE)"),
);
only(new RegExp("^%s$|flight"));
require('./unpaid-alert-rls.spec');
