// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "passesMuteAll: true", "passesMuteAll: false"),
);
only(new RegExp("^%s$"));
require('./unpaid-alert-rls.spec');
