// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "const title = more.length ? 'Unpaid plans' : 'Unpaid plan';", "const title = payload.title;"),
);
only(new RegExp("^no name"));
require('./unpaid-alert-rls.spec');
