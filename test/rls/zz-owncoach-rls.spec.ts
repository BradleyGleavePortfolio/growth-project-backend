// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "r.client_id === client_id && r.coach_id === coach_id", "r.client_id === client_id"),
);
only(new RegExp("goes to another coach"));
require('./unpaid-alert-rls.spec');
