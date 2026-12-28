// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "last_alerted_on < today && apart >= APART", "last_alerted_on < today"),
);
only(new RegExp("flight"));
require('./unpaid-alert-rls.spec');
