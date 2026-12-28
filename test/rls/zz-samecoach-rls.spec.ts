// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "      b.coach_user_id === p.coach_id &&\n", ""),
);
only(new RegExp("refunded; the client bought again"));
require('./unpaid-alert-rls.spec');
