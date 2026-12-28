// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "      this.logger.warn(`unpaid alert: ${what}: ${dunningErrorCode(err)}`);\n", "      throw err;\n"),
);
only(new RegExp("^6:"));
require('./unpaid-alert-rls.spec');
