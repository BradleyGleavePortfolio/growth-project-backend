// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-choice.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-choice.service.ts", "where: { client_user_id: { in: ids }, ...PAID_WHERE }", "where: { client_user_id: { in: ids }, coach_user_id: coachId, ...PAID_WHERE }"),
);
only(new RegExp("refunded; the client bought again"));
require('./unpaid-alert-rls.spec');
