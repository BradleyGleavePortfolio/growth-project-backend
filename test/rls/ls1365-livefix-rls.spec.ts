jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/ls-pend'));
process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(60_000);
// the same on the tried fix
require('../money-webhook-regrant.live.spec');
