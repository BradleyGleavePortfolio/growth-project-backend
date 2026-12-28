// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "more.length ? 'Unpaid plans' : 'Unpaid plan'", "'Unpaid plan'"),
);
only(new RegExp("^3:"));
require('./unpaid-alert-rls.spec');
