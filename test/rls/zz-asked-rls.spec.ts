// @ts-nocheck
import { only } from './zz-only';
jest.mock('../../src/checkout/unpaid-choice/unpaid-alert.service', () =>
  jest.requireActual<typeof import('./zz-mutated')>('./zz-mutated').mutated("src/checkout/unpaid-choice/unpaid-alert.service.ts", "this.prisma.unpaidChoiceAlert.createMany({ data, skipDuplicates: true }),", "this.prisma.unpaidChoiceAlert\n        .createMany({ data, skipDuplicates: true })\n        .then(() => this.prisma.unpaidChoiceAlert.updateMany({ where: { coach_id }, data: { asked_at: new Date() } })),"),
);
only(new RegExp("^6:"));
require('./unpaid-alert-rls.spec');
