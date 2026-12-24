process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(240_000);
require('../money-webhook-regrant.live.spec');
