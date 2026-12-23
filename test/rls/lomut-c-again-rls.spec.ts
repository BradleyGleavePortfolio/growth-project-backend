process.env.LO_MUT = 'c-again';
process.env.MWB3_TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? '').replace(/connection_limit=\d+/, 'connection_limit=12');
require('../money-webhook-regrant.live.spec');
export {};
