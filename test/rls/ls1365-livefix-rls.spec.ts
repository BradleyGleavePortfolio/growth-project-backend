jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/ls-fix'));
process.env.MWB3_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
// the same on the tried fix
require('../money-webhook-regrant.live.spec');
