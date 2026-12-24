// Scratch for the lane only.
jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/dispute-won-alert-m2.service'));
process.env.MWB3_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
require('../money-webhook-regrant.live.spec');
