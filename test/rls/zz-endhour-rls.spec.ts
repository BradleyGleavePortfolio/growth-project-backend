// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "    await this.end({ coach_id: { notIn: coach_id.in }, last_alerted_at: { lt: at } });\n", ""),
);
only(new RegExp("^1:"));
require('./unpaid-alert-rls.spec');
