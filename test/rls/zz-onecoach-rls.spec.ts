// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "        out.failed += 1;\n", "        throw err;\n"),
);
only(new RegExp("holds up nobody"));
require('./unpaid-alert-rls.spec');
