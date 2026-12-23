process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(60_000);
// the live spec with the failing test
require('../money-webhook-regrant.live.spec');
