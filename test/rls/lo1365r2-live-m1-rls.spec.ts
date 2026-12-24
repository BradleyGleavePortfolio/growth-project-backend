// Scratch for the lane only.
jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/dispute-won-alert-m1.service'));
process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
require('../money-webhook-regrant.live.spec');
