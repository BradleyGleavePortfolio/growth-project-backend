// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/notifications/notifications.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/notifications/notifications.service.ts", "data: { body, payload, read_at: null, created_at: new Date() }", "data: { body, payload, created_at: new Date() }"),
);
only(new RegExp("^2:"));
require('./unpaid-alert-rls.spec');
