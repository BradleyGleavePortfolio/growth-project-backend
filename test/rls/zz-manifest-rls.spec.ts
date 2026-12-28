// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/account-deletion/account-deletion.manifest', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/account-deletion/account-deletion.manifest.ts", "  { model: 'UnpaidChoiceAlert', field: 'coach_id', action: del },\n", ""),
);
only(new RegExp("^10:"));
require('./unpaid-alert-rls.spec');
