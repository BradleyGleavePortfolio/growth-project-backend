// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "firstNameOf(realNameOrEmpty(name, email))", "firstNameOf(name)"),
);
only(new RegExp("^a name that"));
require('./unpaid-alert-rls.spec');
