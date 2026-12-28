// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "      usableTimeZone(knownCoachZone(coach)) ??\n", ""),
);
only(new RegExp("no phone gave"));
require('./unpaid-alert-rls.spec');
