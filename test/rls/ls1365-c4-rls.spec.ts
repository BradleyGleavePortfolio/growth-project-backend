jest.mock('../../src/checkout/refund-dispute-handler.service', () => jest.requireActual('../../src/checkout/ls-c4'));
process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(60_000);
// c4
require('../money-webhook-regrant.live.spec');
