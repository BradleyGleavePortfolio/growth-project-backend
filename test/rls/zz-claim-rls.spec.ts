// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "where: { coach_id, last_alerted_at },", "where: { coach_id },"),
);
only(new RegExp("two machines"));
require('./unpaid-alert-rls.spec');
