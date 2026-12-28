// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "    if (!isDunningV2Enabled()) return out;\n", ""),
);
only(new RegExp("FEATURE_DUNNING_V2"));
require('./unpaid-alert-rls.spec');
